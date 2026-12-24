import { pbkdf2, createSHA256 } from 'hash-wasm';
import { User } from '../types';

const TOKEN_KEY = 'drive_auth_token';
const USER_KEY = 'drive_auth_user';
const GUEST_KEY = 'drive_is_guest';
const OFFLINE_USERS_KEY = 'drive_offline_users';
const OFFLINE_TOKEN_PREFIX = 'token_offline_';

// Offline verifier: PBKDF2-SHA256 via hash-wasm, so it also works on plain-HTTP
// LAN pages where crypto.subtle is unavailable.
const OFFLINE_ITERATIONS = 100_000;

type AuthListener = (user: User | null, isGuest: boolean) => void;

interface StoredOfflineUser extends User {
  passwordHash: string;
  salt?: string; // absent on legacy entries (base64-encoded password)
  iterations?: number;
}

/** The server could not be reached at all (as opposed to answering "no"). */
class ServerUnreachableError extends Error {
  constructor() {
    super('Signaling server is offline.');
    this.name = 'ServerUnreachableError';
  }
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

async function hashOfflinePassword(password: string, salt: string, iterations = OFFLINE_ITERATIONS): Promise<string> {
  return pbkdf2({
    password,
    salt,
    iterations,
    hashLength: 32,
    hashFunction: createSHA256(),
    outputType: 'hex'
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function decodeLegacy(hash: string): string | null {
  try {
    return atob(hash);
  } catch {
    return null;
  }
}

class AuthService {
  private currentUser: User | null = null;
  private isGuestMode: boolean = false;
  private listeners: Set<AuthListener> = new Set();

  constructor() {
    this.loadCachedAuth();
    void this.migrateLegacyOfflineUsers();
    if (this.currentUser && !this.isGuestMode) {
      this.validateSession().catch(() => {});
    }
  }

  private loadCachedAuth() {
    try {
      this.isGuestMode = localStorage.getItem(GUEST_KEY) === 'true';
      const cachedUser = localStorage.getItem(USER_KEY);
      if (cachedUser) this.currentUser = JSON.parse(cachedUser);
    } catch (e) {
      console.warn('[AuthService] Error loading cached auth:', e);
    }
  }

  private getAuthHeaders(): HeadersInit {
    const token = localStorage.getItem(TOKEN_KEY);
    return token && !token.startsWith(OFFLINE_TOKEN_PREFIX) ? { Authorization: `Bearer ${token}` } : {};
  }

  /**
   * Calls the auth API, first through the page's own origin (Vite proxy),
   * then directly on port 3001. Throws ServerUnreachableError only when no
   * target answered; a real answer (including 4xx) is returned as-is.
   */
  private async request(endpoint: string, options: RequestInit = {}): Promise<Response> {
    const loc = window.location;
    const targets = [`/api/auth${endpoint}`, `${loc.protocol}//${loc.hostname}:3001/api/auth${endpoint}`];

    for (const url of targets) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 4000);
      try {
        const res = await fetch(url, { ...options, signal: controller.signal });
        // The dev proxy answers 502/503/504 (or a non-JSON page) when the server is down.
        const isJson = (res.headers.get('content-type') || '').includes('application/json');
        if ([502, 503, 504].includes(res.status) || !isJson) continue;
        return res;
      } catch {
        // network error or timeout: try the next target
      } finally {
        clearTimeout(timeoutId);
      }
    }
    throw new ServerUnreachableError();
  }

  private getOfflineUsers(): StoredOfflineUser[] {
    try {
      const raw = localStorage.getItem(OFFLINE_USERS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  }

  private writeOfflineUsers(users: StoredOfflineUser[]) {
    try {
      localStorage.setItem(OFFLINE_USERS_KEY, JSON.stringify(users));
    } catch (e) {
      console.warn('[AuthService] Could not cache offline user:', e);
    }
  }

  private async saveOfflineUser(user: User, password: string) {
    const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
    const entry: StoredOfflineUser = {
      ...user,
      salt,
      iterations: OFFLINE_ITERATIONS,
      passwordHash: await hashOfflinePassword(password, salt)
    };
    const users = this.getOfflineUsers().filter((u) => u.username !== user.username && u.email !== user.email);
    users.push(entry);
    this.writeOfflineUsers(users);
  }

  /** Older builds stored base64(password). Replace those with salted hashes. */
  private async migrateLegacyOfflineUsers() {
    const users = this.getOfflineUsers();
    if (!users.some((u) => !u.salt)) return;
    const migrated: StoredOfflineUser[] = [];
    for (const u of users) {
      if (u.salt) {
        migrated.push(u);
        continue;
      }
      const password = decodeLegacy(u.passwordHash);
      if (password === null) continue; // unreadable: drop it
      const salt = toHex(crypto.getRandomValues(new Uint8Array(16)));
      migrated.push({ ...u, salt, iterations: OFFLINE_ITERATIONS, passwordHash: await hashOfflinePassword(password, salt) });
    }
    this.writeOfflineUsers(migrated);
  }

  private async verifyOffline(entry: StoredOfflineUser, password: string): Promise<boolean> {
    if (!entry.salt) {
      const legacy = decodeLegacy(entry.passwordHash);
      return legacy !== null && constantTimeEqual(legacy, password);
    }
    const hash = await hashOfflinePassword(password, entry.salt, entry.iterations || OFFLINE_ITERATIONS);
    return constantTimeEqual(hash, entry.passwordHash);
  }

  private setSession(user: User, token: string) {
    this.currentUser = user;
    this.isGuestMode = false;
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(user));
    localStorage.removeItem(GUEST_KEY);
    this.notifyListeners();
  }

  private static async errorFrom(res: Response, fallback: string): Promise<Error> {
    try {
      const data = await res.json();
      return new Error(data.error || fallback);
    } catch {
      return new Error(fallback);
    }
  }

  async validateSession(): Promise<User | null> {
    const token = localStorage.getItem(TOKEN_KEY);
    // Offline sessions have nothing to check against on the server.
    if (!token || token.startsWith(OFFLINE_TOKEN_PREFIX)) return this.currentUser;

    try {
      const res = await this.request('/me', { headers: this.getAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (data.user) {
          this.currentUser = data.user;
          this.isGuestMode = false;
          localStorage.setItem(USER_KEY, JSON.stringify(data.user));
          this.notifyListeners();
          return data.user;
        }
      } else if (res.status === 401) {
        this.logout();
      }
    } catch {
      // Server unreachable: keep the cached session so the app works offline.
    }
    return this.currentUser;
  }

  async login(usernameOrEmail: string, password: string): Promise<User> {
    const cleanQuery = usernameOrEmail.trim().toLowerCase();

    let res: Response;
    try {
      res = await this.request('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernameOrEmail, password })
      });
    } catch (err) {
      if (!(err instanceof ServerUnreachableError)) throw err;
      // Offline: accept only an account previously used on this device.
      const match = this.getOfflineUsers().find(
        (u) => u.username.toLowerCase() === cleanQuery || u.email.toLowerCase() === cleanQuery
      );
      if (match && (await this.verifyOffline(match, password))) {
        const { passwordHash: _h, salt: _s, iterations: _i, ...publicUser } = match;
        this.setSession(publicUser, `${OFFLINE_TOKEN_PREFIX}${Date.now()}`);
        return publicUser;
      }
      throw new Error('Signaling server is offline. Sign in with an account used on this device before, or continue in Offline Guest mode.');
    }

    // The server answered: its verdict is final, even if a cached copy would match.
    if (!res.ok) throw await AuthService.errorFrom(res, 'Invalid username or password');
    const data = await res.json();
    await this.saveOfflineUser(data.user, password);
    this.setSession(data.user, data.token);
    return data.user;
  }

  async register(username: string, name: string, email: string, password: string, avatarColor: string = '#2563eb'): Promise<User> {
    const cleanUsername = username.trim().toLowerCase();
    const cleanEmail = email.trim().toLowerCase();

    let res: Response;
    try {
      res = await this.request('/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, name, email, password, avatarColor })
      });
    } catch (err) {
      if (!(err instanceof ServerUnreachableError)) throw err;
      // Offline: create a device-local account.
      if (this.getOfflineUsers().some((u) => u.username === cleanUsername || u.email === cleanEmail)) {
        throw new Error('An account with that username or email already exists on this device');
      }
      const offlineUser: User = {
        id: `usr_offline_${Date.now()}`,
        username: cleanUsername,
        name: name.trim() || cleanUsername,
        email: cleanEmail,
        avatarColor,
        createdAt: Date.now()
      };
      await this.saveOfflineUser(offlineUser, password);
      this.setSession(offlineUser, `${OFFLINE_TOKEN_PREFIX}${Date.now()}`);
      return offlineUser;
    }

    if (!res.ok) throw await AuthService.errorFrom(res, 'Failed to register account');
    const data = await res.json();
    await this.saveOfflineUser(data.user, password);
    this.setSession(data.user, data.token);
    return data.user;
  }

  continueAsGuest(guestName?: string): User {
    const name = guestName || `Guest (${Math.random().toString(36).substring(2, 6).toUpperCase()})`;
    const slug = name.toLowerCase().replace(/\s+/g, '_');
    const guestUser: User = {
      id: `guest_${Date.now()}`,
      username: slug,
      name,
      email: `${slug}@offline.local`,
      avatarColor: '#64748b'
    };

    this.currentUser = guestUser;
    this.isGuestMode = true;
    localStorage.setItem(USER_KEY, JSON.stringify(guestUser));
    localStorage.setItem(GUEST_KEY, 'true');
    localStorage.removeItem(TOKEN_KEY);

    this.notifyListeners();
    return guestUser;
  }

  logout() {
    const headers = this.getAuthHeaders();
    if ('Authorization' in headers) {
      this.request('/logout', { method: 'POST', headers }).catch(() => {});
    }

    this.currentUser = null;
    this.isGuestMode = false;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(GUEST_KEY);

    this.notifyListeners();
  }

  getCurrentUser(): User | null {
    return this.currentUser;
  }

  isGuest(): boolean {
    return this.isGuestMode;
  }

  isAuthenticated(): boolean {
    return !!this.currentUser;
  }

  subscribe(listener: AuthListener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notifyListeners() {
    this.listeners.forEach((fn) => fn(this.currentUser, this.isGuestMode));
  }
}

export const authService = new AuthService();
