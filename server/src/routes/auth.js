const express = require('express');
const router = express.Router();
const authStore = require('../authStore');

/**
 * Small in-memory sliding-window limiter, keyed per client IP (and per
 * account for logins). Enough to stop password guessing on a LAN server
 * without pulling in a dependency.
 */
function createLimiter({ windowMs, max }) {
  const hits = new Map(); // key -> timestamps[]
  setInterval(() => {
    const cutoff = Date.now() - windowMs;
    for (const [key, times] of hits) {
      const recent = times.filter((t) => t > cutoff);
      if (recent.length) hits.set(key, recent);
      else hits.delete(key);
    }
  }, windowMs).unref();

  return {
    /** Returns seconds to wait, or 0 if the request may proceed. */
    check(key) {
      const now = Date.now();
      const times = (hits.get(key) || []).filter((t) => t > now - windowMs);
      hits.set(key, times);
      if (times.length >= max) return Math.ceil((times[0] + windowMs - now) / 1000);
      return 0;
    },
    hit(key) {
      const times = hits.get(key) || [];
      times.push(Date.now());
      hits.set(key, times);
    },
    reset(key) {
      hits.delete(key);
    }
  };
}

const loginFailures = createLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
const registrations = createLimiter({ windowMs: 60 * 60 * 1000, max: 10 });

const clientIp = (req) => req.ip || req.socket.remoteAddress || 'unknown';

function tooMany(res, retryAfter) {
  res.set('Retry-After', String(retryAfter));
  return res.status(429).json({ error: `Too many attempts. Try again in ${Math.ceil(retryAfter / 60)} minute(s).` });
}

function bearerToken(req) {
  const header = req.headers.authorization;
  return header && header.startsWith('Bearer ') ? header.substring(7) : null;
}

function sendError(res, err) {
  const status = err instanceof authStore.AuthError ? err.status : 500;
  if (status === 500) console.error('[Auth]', err);
  return res.status(status).json({ error: status === 500 ? 'Something went wrong' : err.message });
}

// POST /api/auth/register
router.post('/register', async (req, res) => {
  const { username, name, email, password, avatarColor } = req.body || {};
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'Username, email, and password are required' });
  }

  const ip = clientIp(req);
  const wait = registrations.check(ip);
  if (wait) return tooMany(res, wait);

  try {
    const result = await authStore.register(username, name || username, email, password, avatarColor);
    registrations.hit(ip);
    return res.status(201).json({ success: true, user: result.user, token: result.token });
  } catch (err) {
    return sendError(res, err);
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { usernameOrEmail, password } = req.body || {};
  if (!usernameOrEmail || !password) {
    return res.status(400).json({ error: 'Username/email and password are required' });
  }

  // Limit failures both per IP and per account, so one client can't spray
  // many accounts and many clients can't hammer one account.
  const ipKey = `ip:${clientIp(req)}`;
  const accountKey = `acct:${String(usernameOrEmail).trim().toLowerCase()}`;
  const wait = Math.max(loginFailures.check(ipKey), loginFailures.check(accountKey));
  if (wait) return tooMany(res, wait);

  try {
    const result = await authStore.login(usernameOrEmail, password);
    loginFailures.reset(accountKey);
    return res.json({ success: true, user: result.user, token: result.token });
  } catch (err) {
    if (err instanceof authStore.AuthError && err.status === 401) {
      loginFailures.hit(ipKey);
      loginFailures.hit(accountKey);
    }
    return sendError(res, err);
  }
});

// GET /api/auth/me
router.get('/me', (req, res) => {
  const token = bearerToken(req);
  if (!token) return res.status(401).json({ error: 'Missing or invalid token' });

  const user = authStore.getUserByToken(token);
  if (!user) return res.status(401).json({ error: 'Invalid or expired session' });

  return res.json({ success: true, user });
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  authStore.logout(bearerToken(req));
  return res.json({ success: true, message: 'Logged out successfully' });
});

module.exports = router;
