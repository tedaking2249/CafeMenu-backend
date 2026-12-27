import express from 'express';
import bcrypt from 'bcryptjs';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';

export const extrasRouter = express.Router();
const admin = requireAuth('administrator');
const ROLES = ['administrator', 'cashier', 'kitchen', 'waiter'];
const bad = (res, message) => res.status(400).json({ error: 'bad_request', message });
const notFound = (res, message) => res.status(404).json({ error: 'not_found', message });
const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const isJpeg = (b) => Buffer.isBuffer(b) && b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

// ---------- Menu photos ----------
extrasRouter.post('/menu/items/:id/image', admin, express.raw({ type: 'image/jpeg', limit: '1500kb' }), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return notFound(res, 'Item not found');
    if (!isJpeg(req.body)) return bad(res, 'Please choose a valid photo');
    const item = await pool.query('SELECT name_en FROM menu_items WHERE id = $1', [id]);
    if (!item.rowCount) return notFound(res, 'Item not found');
    const ins = await pool.query(
      'INSERT INTO menu_images(item_id, mime, data) VALUES($1,$2,$3) RETURNING id', [id, 'image/jpeg', req.body]
    );
    const url = '/api/images/' + ins.rows[0].id;
    await pool.query('UPDATE menu_items SET image_url = $2, updated_at = now() WHERE id = $1', [id, url]);
    await pool.query('DELETE FROM menu_images WHERE item_id = $1 AND id <> $2', [id, ins.rows[0].id]);
    audit(req.user.id, 'menu_photo_uploaded', { itemId: id, name: item.rows[0].name_en });
    res.json({ url });
  } catch (e) { next(e); }
});

extrasRouter.delete('/menu/items/:id/image', admin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return notFound(res, 'Item not found');
    const r = await pool.query('UPDATE menu_items SET image_url = NULL, updated_at = now() WHERE id = $1 RETURNING name_en', [id]);
    if (!r.rowCount) return notFound(res, 'Item not found');
    await pool.query('DELETE FROM menu_images WHERE item_id = $1', [id]);
    audit(req.user.id, 'menu_photo_removed', { itemId: id, name: r.rows[0].name_en });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- Staff accounts ----------
extrasRouter.get('/users', admin, async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.username, u.full_name, u.role, u.active, u.created_at,
              (SELECT max(a.created_at) FROM audit_log a WHERE a.user_id = u.id AND a.action = 'login') AS last_login
       FROM users u ORDER BY u.active DESC, u.role, u.username`
    );
    res.json({ users: rows });
  } catch (e) { next(e); }
});

extrasRouter.post('/users', admin, async (req, res, next) => {
  try {
    const b = req.body || {};
    const username = clean(b.username, 30).toLowerCase();
    const password = String(b.password || '');
    const role = String(b.role || '');
    const fullName = clean(b.full_name, 80) || username;
    if (!/^[a-z0-9._-]{3,30}$/.test(username)) return bad(res, 'Username: 3 to 30 letters, numbers, dot, dash or underscore');
    if (password.length < 8 || password.length > 200) return bad(res, 'Password must be at least 8 characters');
    if (!ROLES.includes(role)) return bad(res, 'Choose a role');
    const hash = await bcrypt.hash(password, 10);
    const r = await pool.query(
      'INSERT INTO users(username, full_name, password_hash, role) VALUES($1,$2,$3,$4) ON CONFLICT (username) DO NOTHING RETURNING id',
      [username, fullName, hash, role]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'exists', message: 'That username is already taken' });
    audit(req.user.id, 'user_created', { username, role });
    res.status(201).json({ id: r.rows[0].id });
  } catch (e) { next(e); }
});

extrasRouter.patch('/users/:id', admin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return notFound(res, 'Account not found');
    const b = req.body || {};
    const cur = await pool.query('SELECT id, username, role, active FROM users WHERE id = $1', [id]);
    if (!cur.rowCount) return notFound(res, 'Account not found');
    const u = cur.rows[0];

    const sets = [];
    const vals = [];
    const add = (c, v) => { vals.push(v); sets.push(`${c} = $${vals.length}`); };
    let role = u.role;
    let active = u.active;
    const fields = [];
    let pwReset = false;

    if ('full_name' in b) { add('full_name', clean(b.full_name, 80) || u.username); fields.push('name'); }
    if ('role' in b) {
      if (!ROLES.includes(b.role)) return bad(res, 'Choose a valid role');
      role = b.role; add('role', role); fields.push('role');
    }
    if ('active' in b) {
      if (typeof b.active !== 'boolean') return bad(res, 'Invalid request');
      active = b.active; add('active', active); fields.push(active ? 'activated' : 'deactivated');
    }
    if ('password' in b) {
      const p = String(b.password || '');
      if (p.length < 8 || p.length > 200) return bad(res, 'Password must be at least 8 characters');
      add('password_hash', await bcrypt.hash(p, 10));
      pwReset = true;
    }
    if (!sets.length) return res.json({ ok: true });

    if (id === req.user.id && (!active || role !== 'administrator'))
      return bad(res, 'You can’t deactivate or change the role of your own account');
    if (u.role === 'administrator' && u.active && (!active || role !== 'administrator')) {
      const o = await pool.query("SELECT count(*)::int AS n FROM users WHERE role = 'administrator' AND active AND id <> $1", [id]);
      if (o.rows[0].n === 0) return bad(res, 'At least one active administrator is required');
    }

    vals.push(id);
    await pool.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    if (fields.length) audit(req.user.id, 'user_updated', { username: u.username, changes: fields });
    if (pwReset) audit(req.user.id, 'password_reset', { username: u.username });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// ---------- Audit log ----------
extrasRouter.get('/audit', admin, async (req, res, next) => {
  try {
    const action = clean(req.query.action, 60);
    if (action && !/^[a-z_]+$/.test(action)) return bad(res, 'Invalid filter');
    const page = Math.min(10000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const where = action ? 'WHERE a.action = $1' : '';
    const vals = action ? [action] : [];
    const count = await pool.query(`SELECT count(*)::int AS n FROM audit_log a ${where}`, vals);
    const { rows } = await pool.query(
      `SELECT a.id, a.action, a.details, a.created_at, u.username
       FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ${where}
       ORDER BY a.created_at DESC, a.id DESC LIMIT 50 OFFSET ${(page - 1) * 50}`, vals
    );
    const actions = await pool.query('SELECT DISTINCT action FROM audit_log ORDER BY action');
    res.json({
      entries: rows,
      total: count.rows[0].n,
      page,
      pages: Math.max(1, Math.ceil(count.rows[0].n / 50)),
      actions: actions.rows.map((r) => r.action),
    });
  } catch (e) { next(e); }
});