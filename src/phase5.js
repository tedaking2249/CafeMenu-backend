import express from 'express';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';

const TZ = 'Africa/Addis_Ababa';
const DEFAULTS = {
  wifi_enabled: 'false',
  wifi_name: '',
  wifi_password: '',
  wifi_security: 'WPA',
  games_enabled: 'true',
  menu_url: '',
};

export async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const s = { ...DEFAULTS };
  for (const r of rows) if (r.key in DEFAULTS) s[r.key] = r.value;
  return s;
}

// What a customer may see after ordering (or null when Wi-Fi sharing is off)
export function publicWifi(s) {
  if (s.wifi_enabled !== 'true' || !s.wifi_name) return null;
  const open = s.wifi_security === 'nopass' || !s.wifi_password;
  return { name: s.wifi_name, password: open ? '' : s.wifi_password, security: open ? 'nopass' : 'WPA' };
}

const toApi = (s) => ({
  wifiEnabled: s.wifi_enabled === 'true',
  wifiName: s.wifi_name,
  wifiPassword: s.wifi_password,
  wifiSecurity: s.wifi_security === 'nopass' ? 'nopass' : 'WPA',
  gamesEnabled: s.games_enabled !== 'false',
  menuUrl: s.menu_url,
});

const bad = (res, message) => res.status(400).json({ error: 'bad_request', message });
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (s) => {
  if (!DATE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const dayNum = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const todayAddis = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const inRange = (col) =>
  `${col} >= $1::date::timestamp AT TIME ZONE '${TZ}' AND ${col} < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'`;

export const phase5Router = express.Router();
const admin = requireAuth('administrator');

phase5Router.get('/settings', admin, async (_req, res, next) => {
  try { res.json({ settings: toApi(await getSettings()) }); } catch (e) { next(e); }
});

phase5Router.put('/settings', admin, async (req, res, next) => {
  try {
    const b = req.body || {};
    const n = toApi(await getSettings());

    if ('wifiEnabled' in b) {
      if (typeof b.wifiEnabled !== 'boolean') return bad(res, 'Invalid request');
      n.wifiEnabled = b.wifiEnabled;
    }
    if ('wifiName' in b) {
      n.wifiName = String(b.wifiName ?? '').trim();
      if (Buffer.byteLength(n.wifiName) > 32) return bad(res, 'The Wi-Fi name is too long (32 characters at most)');
    }
    if ('wifiSecurity' in b) {
      if (!['WPA', 'nopass'].includes(b.wifiSecurity)) return bad(res, 'Invalid Wi-Fi security type');
      n.wifiSecurity = b.wifiSecurity;
    }
    if ('wifiPassword' in b) {
      n.wifiPassword = String(b.wifiPassword ?? '');
      if (n.wifiPassword.length > 63) return bad(res, 'The Wi-Fi password is too long (63 characters at most)');
    }
    if ('gamesEnabled' in b) {
      if (typeof b.gamesEnabled !== 'boolean') return bad(res, 'Invalid request');
      n.gamesEnabled = b.gamesEnabled;
    }
    if ('menuUrl' in b) {
      let u = String(b.menuUrl ?? '').trim();
      if (u) {
        try {
          const p = new URL(u);
          if (!/^https?:$/.test(p.protocol)) throw new Error('protocol');
          u = p.origin + (p.pathname === '/' ? '' : p.pathname.replace(/\/+$/, ''));
        } catch { return bad(res, 'Enter a full address such as https://menu.mycafe.com'); }
      }
      if (u.length > 200) return bad(res, 'That address is too long');
      n.menuUrl = u;
    }
    if (n.wifiEnabled) {
      if (!n.wifiName) return bad(res, 'Enter the Wi-Fi name');
      if (n.wifiSecurity === 'WPA' && n.wifiPassword.length < 8)
        return bad(res, 'A Wi-Fi password needs at least 8 characters, or choose “No password”');
    }

    const map = {
      wifi_enabled: String(n.wifiEnabled),
      wifi_name: n.wifiName,
      wifi_password: n.wifiSecurity === 'nopass' ? '' : n.wifiPassword,
      wifi_security: n.wifiSecurity,
      games_enabled: String(n.gamesEnabled),
      menu_url: n.menuUrl,
    };
    for (const [k, v] of Object.entries(map)) {
      await pool.query(
        `INSERT INTO settings(key, value) VALUES($1,$2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [k, v]
      );
    }
    audit(req.user.id, 'settings_updated', { changed: Object.keys(b) });
    res.json({ settings: n });
  } catch (e) { next(e); }
});

phase5Router.get('/feedback', admin, async (req, res, next) => {
  try {
    const t = todayAddis();
    const from = String(req.query.from || addDays(t, -29));
    const to = String(req.query.to || t);
    if (!validDate(from) || !validDate(to)) return bad(res, 'Enter valid dates');
    if (from > to) return bad(res, 'The start date must not be after the end date');
    if (dayNum(to) - dayNum(from) > 366) return bad(res, 'Choose a range of one year or less');
    const args = [from, to];

    const [items, dist, svc, comments] = await Promise.all([
      pool.query(
        `SELECT m.id AS item_id, m.name_en, m.name_am,
                ROUND(AVG(r.stars)::numeric, 2)::float AS avg, COUNT(*)::int AS n
         FROM item_ratings r JOIN menu_items m ON m.id = r.item_id
         WHERE ${inRange('r.created_at')}
         GROUP BY m.id, m.name_en, m.name_am`, args),
      pool.query(
        `SELECT stars, COUNT(*)::int AS n FROM item_ratings r WHERE ${inRange('r.created_at')} GROUP BY stars`, args),
      pool.query(
        `SELECT ROUND(AVG(service_stars)::numeric, 2)::float AS avg, COUNT(service_stars)::int AS n, COUNT(*)::int AS feedbacks
         FROM order_feedback f WHERE ${inRange('f.created_at')}`, args),
      pool.query(
        `SELECT f.order_id, f.service_stars, f.comment, f.created_at, o.order_number, t.number AS table_number
         FROM order_feedback f
         JOIN orders o ON o.id = f.order_id
         JOIN cafe_tables t ON t.id = o.table_id
         WHERE ${inRange('f.created_at')} AND (f.comment <> '' OR f.service_stars IS NOT NULL)
         ORDER BY f.created_at DESC LIMIT 60`, args),
    ]);

    const ids = comments.rows.map((c) => c.order_id);
    const rated = ids.length
      ? (await pool.query(
          `SELECT r.order_id, m.name_en, r.stars FROM item_ratings r JOIN menu_items m ON m.id = r.item_id
           WHERE r.order_id = ANY($1::uuid[]) ORDER BY r.id`, [ids])).rows
      : [];
    const by = {};
    for (const r of rated) (by[r.order_id] ||= []).push({ name: r.name_en, stars: r.stars });

    const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    let sum = 0, total = 0;
    for (const d of dist.rows) { counts[d.stars] = d.n; sum += d.stars * d.n; total += d.n; }

    res.json({
      from, to,
      itemAverage: total ? Math.round((sum / total) * 100) / 100 : 0,
      itemRatingCount: total,
      distribution: counts,
      service: { avg: svc.rows[0].avg || 0, n: svc.rows[0].n },
      feedbackCount: svc.rows[0].feedbacks,
      items: items.rows,
      comments: comments.rows.map((c) => ({ ...c, ratings: by[c.order_id] || [] })),
    });
  } catch (e) { next(e); }
});