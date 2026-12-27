import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import { pool, warmUp, startKeepWarm } from './db.js';
import { authRouter, clearUserCache } from './auth.js';
import { staffRouter } from './staff.js';
import { extrasRouter } from './extras.js';
import { phase5Router, getSettings, publicWifi } from './phase5.js';
import { serviceRouter } from './service.js';
import { drawerRouter } from './drawer.js';
import { cached, clearCache } from './cache.js';

const app = express();
app.use(compression());
app.use(cors({ origin: process.env.CLIENT_ORIGIN ? process.env.CLIENT_ORIGIN.split(',') : true }));
app.use(express.json({ limit: '50kb' }));

const MANUAL_TABLE = process.env.ALLOW_MANUAL_TABLE !== 'false';
const UUID = /^[0-9a-f-]{36}$/i;
const settings = () => cached('settings', 20000, getSettings);

// A table is identified by its QR token, by "takeaway", or (when allowed) by its number.
// Table number 0 is the reserved takeaway counter; it can't be reached by typing a number.
function tableByRef(ref) {
  const s = String(ref ?? '').trim();
  if (!s || s.length > 100) return Promise.resolve(null);
  const isNum = /^\d{1,4}$/.test(s);
  if (isNum && (!MANUAL_TABLE || Number(s) === 0)) return Promise.resolve(null);
  return cached('table:' + s, 60000, async () => {
    let q;
    if (s === 'takeaway') q = pool.query('SELECT id, number FROM cafe_tables WHERE number = 0 AND active');
    else if (isNum) q = pool.query('SELECT id, number FROM cafe_tables WHERE number = $1 AND active', [Number(s)]);
    else q = pool.query('SELECT id, number FROM cafe_tables WHERE qr_token = $1 AND active', [s]);
    const { rows } = await q;
    return rows[0] || null;
  });
}

app.get('/api/health', async (_req, res) => {
  try { await pool.query('SELECT 1'); res.json({ ok: true }); }
  catch { res.status(500).json({ ok: false }); }
});

app.get('/api/config', async (_req, res) => {
  try {
    const [s, tk] = await Promise.all([settings(), tableByRef('takeaway')]);
    res.json({ manualTable: MANUAL_TABLE, gamesEnabled: s.games_enabled !== 'false', takeaway: !!tk });
  } catch { res.json({ manualTable: MANUAL_TABLE, gamesEnabled: true, takeaway: false }); }
});

app.get('/api/images/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).end();
    const { rows } = await pool.query('SELECT mime, data FROM menu_images WHERE id = $1', [id]);
    if (!rows[0]) return res.status(404).end();
    res.set('Content-Type', rows[0].mime);
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(rows[0].data);
  } catch (e) { next(e); }
});

// Any successful staff change clears the caches, so edits show up immediately.
app.use('/api/staff', (req, res, next) => {
  if (req.method !== 'GET') {
    res.on('finish', () => {
      if (res.statusCode < 400) { clearCache(); clearUserCache(); }
    });
  }
  next();
});

app.use('/api/auth', authRouter);
app.use('/api/staff', staffRouter);
app.use('/api/staff', extrasRouter);
app.use('/api/staff', phase5Router);
app.use('/api/staff', serviceRouter);
app.use('/api/staff', drawerRouter);

async function loadMenu() {
  const [c, i, p] = await Promise.all([
    pool.query('SELECT id, name_en, name_am, icon FROM categories ORDER BY sort_order, id'),
    pool.query(`SELECT m.id, m.category_id, m.name_en, m.name_am, m.description_en, m.description_am,
                m.price::float AS price, m.available, m.image_url, m.tags,
                COALESCE(r.avg, 0)::float AS rating, COALESCE(r.n, 0)::int AS rating_count
                FROM menu_items m
                LEFT JOIN (
                  SELECT item_id, ROUND(AVG(stars)::numeric, 1) AS avg, COUNT(*) AS n
                  FROM item_ratings GROUP BY item_id
                ) r ON r.item_id = m.id
                WHERE NOT m.archived ORDER BY m.category_id, m.id`),
    pool.query(`SELECT oi.item_id
                FROM order_items oi JOIN orders o ON o.id = oi.order_id
                WHERE o.status <> 'cancelled' AND o.created_at > now() - interval '30 days'
                GROUP BY oi.item_id HAVING SUM(oi.quantity) >= 3
                ORDER BY SUM(oi.quantity) DESC LIMIT 4`),
  ]);
  const hot = new Set(p.rows.map((r) => r.item_id));
  return { categories: c.rows, items: i.rows.map((x) => ({ ...x, popular: hot.has(x.id) })) };
}

app.get('/api/menu', async (req, res, next) => {
  try {
    const [table, menu] = await Promise.all([tableByRef(req.query.t), cached('menu', 15000, loadMenu)]);
    if (!table) return res.status(404).json({ error: 'invalid_table', message: 'Unknown or inactive table' });
    res.json({ table, categories: menu.categories, items: menu.items });
  } catch (e) { next(e); }
});

const orderLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 60, standardHeaders: true, legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many orders from this device. Please ask a staff member.' },
});
const feedbackLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many requests from this device. Please try again later.' },
});
const serviceLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'rate_limited', message: 'Too many requests from this device. Please ask a staff member.' },
});

app.post('/api/orders', orderLimiter, async (req, res, next) => {
  try {
    const { token, items, name: rawName, phone: rawPhone } = req.body || {};
    if (!Array.isArray(items) || items.length === 0 || items.length > 50)
      return res.status(400).json({ error: 'bad_request', message: 'Your cart is empty' });

    const lines = new Map();
    for (const l of items) {
      const id = Number(l?.id), qty = Number(l?.qty);
      if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 20)
        return res.status(400).json({ error: 'bad_request', message: 'Invalid item or quantity' });
      const prev = lines.get(id);
      lines.set(id, { qty: (prev?.qty || 0) + qty, note: String(l.note || '').slice(0, 200) });
    }

    // The table check and the price check always read live data, in parallel.
    const [table, found] = await Promise.all([
      tableByRef(token),
      pool.query(
        'SELECT id, name_en, name_am, price, available FROM menu_items WHERE id = ANY($1) AND NOT archived',
        [[...lines.keys()]]
      ),
    ]);
    if (!table) return res.status(404).json({ error: 'invalid_table', message: 'Unknown or inactive table' });

    const isTake = table.number === 0;
    let name = '', phone = '';
    if (isTake) {
      name = String(rawName ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
      phone = String(rawPhone ?? '').trim().slice(0, 20);
      if (name.length < 2) return res.status(400).json({ error: 'bad_request', message: 'Please enter your name so we can call you for pickup' });
      if (phone && !/^[+0-9][0-9 +()\-]{5,19}$/.test(phone))
        return res.status(400).json({ error: 'bad_request', message: 'Enter a valid phone number or leave it empty' });
    }

    const rows = found.rows;
    if (rows.length !== lines.size)
      return res.status(409).json({ error: 'unavailable', message: 'Some items are no longer on the menu' });
    const sold = rows.filter((r) => !r.available);
    if (sold.length)
      return res.status(409).json({ error: 'unavailable', message: 'Sold out: ' + sold.map((r) => r.name_en).join(', ') });

    let cents = 0;
    for (const r of rows) cents += Math.round(Number(r.price) * 100) * lines.get(r.id).qty;
    const total = cents / 100;

    // One statement creates the order and all its items together (atomic, a single round trip).
    const ins = await pool.query(
      `WITH o AS (
         INSERT INTO orders(table_id, total, order_type, customer_name, customer_phone)
         VALUES($1, $2, $9, $10, $11) RETURNING id, order_number
       ), i AS (
         INSERT INTO order_items(order_id, item_id, name_en, name_am, unit_price, quantity, note)
         SELECT o.id, x.item_id, x.name_en, x.name_am, x.unit_price, x.quantity, x.note
         FROM o, unnest($3::int[], $4::text[], $5::text[], $6::numeric[], $7::int[], $8::text[])
              AS x(item_id, name_en, name_am, unit_price, quantity, note)
         RETURNING 1
       )
       SELECT id, order_number FROM o`,
      [
        table.id, total.toFixed(2),
        rows.map((r) => r.id),
        rows.map((r) => r.name_en),
        rows.map((r) => r.name_am),
        rows.map((r) => String(r.price)),
        rows.map((r) => lines.get(r.id).qty),
        rows.map((r) => lines.get(r.id).note),
        isTake ? 'takeaway' : 'dine_in', name, phone,
      ]
    );

    let wifi = null;
    try { wifi = publicWifi(await settings()); } catch { /* Wi-Fi is optional */ }
    res.status(201).json({ id: ins.rows[0].id, orderNumber: ins.rows[0].order_number, total, table: table.number, wifi });
  } catch (e) { next(e); }
});

app.get('/api/orders/:id', async (req, res, next) => {
  try {
    if (!UUID.test(req.params.id)) return res.status(404).json({ error: 'not_found' });
    const [o, items] = await Promise.all([
      pool.query(
        `SELECT o.order_number, o.status, o.total::float AS total, t.number AS table_number,
                EXISTS (SELECT 1 FROM order_feedback f WHERE f.order_id = o.id) AS rated
         FROM orders o JOIN cafe_tables t ON t.id = o.table_id WHERE o.id = $1`,
        [req.params.id]
      ),
      pool.query('SELECT item_id, name_en, name_am, quantity FROM order_items WHERE order_id = $1 ORDER BY id', [req.params.id]),
    ]);
    if (!o.rows[0]) return res.status(404).json({ error: 'not_found' });
    const r = o.rows[0];
    let wifi = null;
    if (r.status !== 'cancelled') {
      try { wifi = publicWifi(await settings()); } catch { /* Wi-Fi is optional */ }
    }
    res.json({
      orderNumber: r.order_number, status: r.status, total: r.total, table: r.table_number,
      rated: r.rated, items: items.rows, wifi,
    });
  } catch (e) { next(e); }
});

app.get('/api/service-requests', async (req, res, next) => {
  try {
    const table = await tableByRef(req.query.t);
    if (!table || table.number === 0) return res.json({ open: [] });
    const { rows } = await pool.query(
      `SELECT kind FROM service_requests
       WHERE table_id = $1 AND status = 'open' AND created_at > now() - interval '3 hours'`, [table.id]);
    res.json({ open: rows.map((r) => r.kind) });
  } catch (e) { next(e); }
});

app.post('/api/service-requests', serviceLimiter, async (req, res, next) => {
  try {
    const kind = String(req.body?.kind || '');
    if (!['waiter', 'bill'].includes(kind)) return res.status(400).json({ error: 'bad_request', message: 'Invalid request' });
    const table = await tableByRef(req.body?.token);
    if (!table || table.number === 0) return res.status(404).json({ error: 'invalid_table', message: 'Unknown or inactive table' });
    // An old request nobody handled must not block a new one.
    await pool.query(
      `UPDATE service_requests SET status = 'done', handled_at = now()
       WHERE table_id = $1 AND kind = $2 AND status = 'open' AND created_at < now() - interval '3 hours'`,
      [table.id, kind]
    );
    await pool.query(
      `INSERT INTO service_requests(table_id, kind) VALUES($1,$2)
       ON CONFLICT (table_id, kind) WHERE status = 'open' DO NOTHING`,
      [table.id, kind]
    );
    res.status(201).json({ ok: true });
  } catch (e) { next(e); }
});

app.post('/api/orders/:id/feedback', feedbackLimiter, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = req.params.id;
    if (!UUID.test(id)) return res.status(404).json({ error: 'not_found', message: 'Order not found' });
    const b = req.body || {};
    const comment = String(b.comment ?? '').trim().slice(0, 500);
    const service = b.service === undefined || b.service === null || b.service === '' ? null : Number(b.service);
    if (service !== null && (!Number.isInteger(service) || service < 1 || service > 5))
      return res.status(400).json({ error: 'bad_request', message: 'Invalid service rating' });

    const ratings = Array.isArray(b.ratings) ? b.ratings : [];
    if (ratings.length > 50) return res.status(400).json({ error: 'bad_request', message: 'Too many ratings' });
    const parsed = new Map();
    for (const r of ratings) {
      const item = Number(r?.id), stars = Number(r?.stars);
      if (!Number.isInteger(item) || !Number.isInteger(stars) || stars < 1 || stars > 5)
        return res.status(400).json({ error: 'bad_request', message: 'Invalid rating' });
      parsed.set(item, stars);
    }
    if (!parsed.size && service === null && !comment)
      return res.status(400).json({ error: 'bad_request', message: 'Add a rating or a comment' });

    const o = await client.query('SELECT status FROM orders WHERE id = $1', [id]);
    if (!o.rowCount) return res.status(404).json({ error: 'not_found', message: 'Order not found' });
    if (!['ready', 'served'].includes(o.rows[0].status))
      return res.status(409).json({ error: 'not_ready', message: 'Feedback opens when your order is ready' });

    const own = await client.query('SELECT DISTINCT item_id FROM order_items WHERE order_id = $1', [id]);
    const allowed = new Set(own.rows.map((r) => r.item_id));
    for (const k of parsed.keys())
      if (!allowed.has(k)) return res.status(400).json({ error: 'bad_request', message: 'Some items are not part of this order' });

    await client.query('BEGIN');
    const f = await client.query(
      'INSERT INTO order_feedback(order_id, service_stars, comment) VALUES($1,$2,$3) ON CONFLICT (order_id) DO NOTHING RETURNING order_id',
      [id, service, comment]
    );
    if (!f.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'already_sent', message: 'Feedback was already sent for this order' });
    }
    for (const [item, stars] of parsed) {
      await client.query('INSERT INTO item_ratings(order_id, item_id, stars) VALUES($1,$2,$3)', [id, item, stars]);
    }
    await client.query('COMMIT');
    res.status(201).json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { client.release(); }
});

app.use((err, _req, res, _next) => {
  if (err.type === 'entity.too.large')
    return res.status(413).json({ error: 'too_large', message: 'That file is too large' });
  console.error(err);
  res.status(500).json({ error: 'server_error', message: 'Something went wrong' });
});

const port = process.env.PORT || 5000;
app.listen(port, () => {
  console.log(`API running on http://localhost:${port}`);
  warmUp(4);
  startKeepWarm();
});