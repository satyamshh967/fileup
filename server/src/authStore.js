const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');

const pbkdf2 = promisify(crypto.pbkdf2);

const DATA_DIR = path.join(__dirname, '..', 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

// OWASP (2023) guidance for PBKDF2-HMAC-SHA256. Hashes made with fewer
// iterations (older accounts) are upgraded on the next successful login.
const PBKDF2_ITERATIONS = 600000;
const LEGACY_ITERATIONS = 10000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : fallback;
  } catch (err) {
    console.warn(`[AuthStore] Could not read ${path.basename(file)}:`, err.message);
    return fallback;
  }
}

const tokenKey = (token) => crypto.createHash('sha256').update(token).digest('hex');

function publicUser(user) {
  const { salt, hash, iterations, ...rest } = user;
  return rest;
}

class AuthStore {
  constructor() {
    this.users = new Map(); // id -> user
    this.sessions = new Map(); // sha256(token) -> { userId, expiresAt }  (raw tokens are never stored)
    this.init();
  }

  init() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (err) {
      console.warn('[AuthStore] Could not create data dir:', err.message);
    }

    const list = readJson(USERS_FILE, []);
    if (Array.isArray(list)) list.forEach((u) => this.users.set(u.id, u));

    const now = Date.now();
    const sessions = readJson(SESSIONS_FILE, {});
    for (const [key, s] of Object.entries(sessions || {})) {
      if (s && s.expiresAt > now && this.users.has(s.userId)) this.sessions.set(key, s);
    }
  }

  save() {
    try {
      writeJsonAtomic(USERS_FILE, Array.from(this.users.values()));
    } catch (err) {
      console.warn('[AuthStore] Could not save users file:', err.message);
    }
  }

  saveSessions() {
    try {
      writeJsonAtomic(SESSIONS_FILE, Object.fromEntries(this.sessions));
    } catch (err) {
      console.warn('[AuthStore] Could not save sessions file:', err.message);
    }
  }

  async hashPassword(password, salt, iterations = PBKDF2_ITERATIONS) {
    return (await pbkdf2(password, salt, iterations, 64, 'sha256')).toString('hex');
  }

  async verifyPassword(user, password) {
    const expected = Buffer.from(user.hash, 'hex');
    const actual = Buffer.from(await this.hashPassword(password, user.salt, user.iterations || LEGACY_ITERATIONS), 'hex');
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  }

  async setHash(user, password) {
    user.salt = crypto.randomBytes(16).toString('hex');
    user.iterations = PBKDF2_ITERATIONS;
    user.hash = await this.hashPassword(password, user.salt, user.iterations);
  }

  createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    this.sessions.set(tokenKey(token), { userId, expiresAt: Date.now() + SESSION_TTL_MS });
    this.saveSessions();
    return token;
  }

  static validate({ username, email, password }) {
    if (!USERNAME_RE.test(username)) {
      throw new AuthError('Username must be 3-32 characters: letters, numbers, dot, dash or underscore');
    }
    if (!EMAIL_RE.test(email) || email.length > 254) throw new AuthError('Enter a valid email address');
    if (typeof password !== 'string' || password.length < 8) throw new AuthError('Password must be at least 8 characters');
    if (password.length > 256) throw new AuthError('Password is too long');
  }

  findUser(usernameOrEmail) {
    const query = String(usernameOrEmail || '').trim().toLowerCase();
    for (const u of this.users.values()) {
      if (u.username === query || u.email === query) return u;
    }
    return null;
  }

  async register(username, name, email, password, avatarColor = '#2563eb') {
    const cleanUsername = String(username || '').trim().toLowerCase();
    const cleanEmail = String(email || '').trim().toLowerCase();
    AuthStore.validate({ username: cleanUsername, email: cleanEmail, password });

    for (const u of this.users.values()) {
      if (u.username === cleanUsername) throw new AuthError('Username already exists', 409);
      if (u.email === cleanEmail) throw new AuthError('Email already registered', 409);
    }

    const user = {
      id: `usr_${crypto.randomBytes(8).toString('hex')}`,
      username: cleanUsername,
      name: String(name || '').trim().slice(0, 80) || cleanUsername,
      email: cleanEmail,
      avatarColor: /^#[0-9a-fA-F]{6}$/.test(avatarColor) ? avatarColor : '#2563eb',
      createdAt: Date.now()
    };
    await this.setHash(user, password);
    this.users.set(user.id, user);
    this.save();

    return { user: publicUser(user), token: this.createSession(user.id) };
  }

  async login(usernameOrEmail, password) {
    const user = this.findUser(usernameOrEmail);
    if (!user) {
      // Spend comparable time so response timing doesn't reveal which usernames exist.
      await this.hashPassword(String(password), 'timing-equalizer');
      throw new AuthError('Invalid username or password', 401);
    }
    if (!(await this.verifyPassword(user, String(password)))) {
      throw new AuthError('Invalid username or password', 401);
    }
    if ((user.iterations || LEGACY_ITERATIONS) < PBKDF2_ITERATIONS) {
      await this.setHash(user, String(password));
      this.save();
    }
    return { user: publicUser(user), token: this.createSession(user.id) };
  }

  getUserByToken(token) {
    if (!token) return null;
    const key = tokenKey(token);
    const session = this.sessions.get(key);
    if (!session) return null;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(key);
      this.saveSessions();
      return null;
    }
    const user = this.users.get(session.userId);
    return user ? publicUser(user) : null;
  }

  logout(token) {
    if (token && this.sessions.delete(tokenKey(token))) this.saveSessions();
    return true;
  }

  /** Used by scripts/reset-password.js. Signs the user out everywhere. */
  async setPassword(usernameOrEmail, newPassword) {
    const user = this.findUser(usernameOrEmail);
    if (!user) throw new AuthError(`No account found for "${usernameOrEmail}"`, 404);
    if (typeof newPassword !== 'string' || newPassword.length < 8) throw new AuthError('Password must be at least 8 characters');
    await this.setHash(user, newPassword);
    this.save();
    this.revokeSessions(user.id);
    return user.username;
  }

  deleteUser(usernameOrEmail) {
    const user = this.findUser(usernameOrEmail);
    if (!user) throw new AuthError(`No account found for "${usernameOrEmail}"`, 404);
    this.users.delete(user.id);
    this.save();
    this.revokeSessions(user.id);
    return user.username;
  }

  revokeSessions(userId) {
    let changed = false;
    for (const [key, s] of this.sessions.entries()) {
      if (s.userId === userId) {
        this.sessions.delete(key);
        changed = true;
      }
    }
    if (changed) this.saveSessions();
  }
}

module.exports = new AuthStore();
module.exports.AuthError = AuthError;
