import 'dotenv/config';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import rateLimit from 'express-rate-limit';
import { pool } from './db.js';

const SECRET = process.env.JWT_SECRET;
if (!SECRET || SECRET.length < 16) {
  console.error('JWT_SECRET is missing or too short in server/.env');
  process.exit(1);
}

export function audit(userId, action, details = {}) {
  return pool
    .query('INSERT INTO audit_log(user_id, action, details) VALUES($1,$2,$3)', [userId, action, JSON.stringify(details)])
    .catch((e) => console.error('audit failed', e.message));
}

// Staff look-ups are cached for a few seconds so every request doesn't wait on the database.
const userCache = new Map();
const USER_TTL = 20000;
export const clearUserCache = () => userCache.clear();

async function loadUser(id) {
  const hit = userCache.get(id);
  if (hit && hit.exp > Date.now()) return hit.user;
  const { rows } = await pool.query(
    'SELECT id, username, full_name, role FROM users WHERE id = $1 AND active', [id]
  );
  const user = rows[0] || null;
  if (userCache.size > 200) userCache.clear();
  if (user) userCache.set(id, { user, exp: Date.now() + USER_TTL });
  return user;
}

export function requireAuth(...roles) {
  return async (req, res, next) => {
    try {
      const h = req.headers.authorization || '';
      const token = h.startsWith('Bearer ') ? h.slice(7) : '';
      if (!token) return res.status(401).json({ error: 'unauthorized', message: 'Sign in to continue' });
      let payload;
      try { payload = jwt.verify(token, SECRET); }
      catch { return res.status(401).json({ error: 'unauthorized', message: 'Your session expired. Sign in again.' }); }
      const user = await loadUser(payload.sub);
      if (!user) return res.status(401).json({ error: 'unauthorized', message: 'Your account is no longer active' });
      if (roles.length && !roles.includes(user.role))
        return res.status(403).json({ error: 'forbidden', message: 'You don’t have access to this' });
      req.user = user;
      next();
    } catch (e) { next(e); }
  };
}

const publicUser = (u) => ({ id: u.id, username: u.username, fullName: u.full_name, role: u.role });
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many attempts. Try again in a few minutes.' },
});

export const authRouter = express.Router();

authRouter.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const username = String(req.body?.username || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    if (!username || !password || password.length > 200)
      return res.status(400).json({ error: 'bad_request', message: 'Enter your username and password' });
    const { rows } = await pool.query('SELECT * FROM users WHERE username = $1 AND active', [username]);
    const user = rows[0];
    const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) return res.status(401).json({ error: 'bad_login', message: 'Wrong username or password' });
    const token = jwt.sign({ sub: user.id, role: user.role }, SECRET, { expiresIn: '12h' });
    audit(user.id, 'login', { ip: req.ip });
    res.json({ token, user: publicUser(user) });
  } catch (e) { next(e); }
});

authRouter.get('/me', requireAuth(), (req, res) => res.json({ user: publicUser(req.user) }));