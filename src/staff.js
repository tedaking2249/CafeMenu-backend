import express from 'express';
import crypto from 'node:crypto';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';
import { adminRouter } from './admin.js';
import { cashierRouter } from './cashier.js';
import { reportsRouter } from './reports.js';

export const staffRouter = express.Router();
const UUID = /^[0-9a-f-]{36}$/i;
const newToken = () => crypto.randomBytes(9).toString('hex');

staffRouter.use(adminRouter);
staffRouter.use(cashierRouter);
staffRouter.use(reportsRouter);

staffRouter.get('/kitchen/orders', requireAuth('kitchen', 'administrator', 'waiter'), async (_req, res, next) => {
  try {
    const { rows: orders } = await pool.query(
      `SELECT o.id, o.order_number, o.status, o.created_at, t.number AS table_number, o.order_type, o.customer_name, o.customer_phone
       FROM orders o JOIN cafe_tables t ON t.id = o.table_id
       WHERE o.status IN ('received','preparing','ready')
       ORDER BY o.created_at`
    );
    const ids = orders.map((o) => o.id);
    const items = ids.length
      ? (await pool.query(
          'SELECT order_id, name_en, name_am, quantity, note FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id',
          [ids]
        )).rows
      : [];
    const by = {};
    for (const i of items) (by[i.order_id] ||= []).push(i);
    res.json({ orders: orders.map((o) => ({ ...o, items: by[o.id] || [] })) });
  } catch (e) { next(e); }
});

const PREV = { preparing: 'received', ready: 'preparing', served: 'ready' };

staffRouter.patch('/kitchen/orders/:id/status', requireAuth('kitchen', 'administrator', 'waiter'), async (req, res, next) => {
  try {
    const { id } = req.params;
    const status = String(req.body?.status || '');
    if (!UUID.test(id)) return res.status(404).json({ error: 'not_found', message: 'Order not found' });
    let r;
    if (req.user.role === 'waiter' && status !== 'served') return res.status(403).json({ error: 'forbidden', message: 'Waiters can only mark orders as served' });
    if (PREV[status]) {
      r = await pool.query(
        'UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 AND status = $3 RETURNING order_number',
        [id, status, PREV[status]]
      );
    } else if (status === 'cancelled') {
      if (req.user.role !== 'administrator')
        return res.status(403).json({ error: 'forbidden', message: 'Only an administrator can cancel orders' });
      r = await pool.query(
        `UPDATE orders SET status = 'cancelled', updated_at = now()
         WHERE id = $1 AND status IN ('received','preparing') AND payment_status <> 'paid'
         RETURNING order_number`,
        [id]
      );
    } else {
      return res.status(400).json({ error: 'bad_request', message: 'Invalid status' });
    }
    if (!r.rowCount)
      return res.status(409).json({ error: 'conflict', message: 'This order can’t be changed that way (already updated, or paid). The board has been refreshed.' });
    if (status === 'cancelled') audit(req.user.id, 'order_cancelled', { orderId: id, orderNumber: r.rows[0].order_number });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

staffRouter.get('/tables', requireAuth('administrator'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT id, number, qr_token, active, created_at FROM cafe_tables ORDER BY number');
    res.json({ tables: rows });
  } catch (e) { next(e); }
});

staffRouter.post('/tables', requireAuth('administrator'), async (req, res, next) => {
  try {
    const number = Number(req.body?.number);
    if (!Number.isInteger(number) || number < 1 || number > 9999)
      return res.status(400).json({ error: 'bad_request', message: 'Enter a table number from 1 to 9999' });
    const r = await pool.query(
      'INSERT INTO cafe_tables(number, qr_token) VALUES($1,$2) ON CONFLICT (number) DO NOTHING RETURNING id, number, qr_token, active, created_at',
      [number, newToken()]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'exists', message: `Table ${number} already exists` });
    audit(req.user.id, 'table_created', { number });
    res.status(201).json({ table: r.rows[0] });
  } catch (e) { next(e); }
});

staffRouter.patch('/tables/:id', requireAuth('administrator'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const active = req.body?.active;
    if (!Number.isInteger(id) || typeof active !== 'boolean')
      return res.status(400).json({ error: 'bad_request', message: 'Invalid request' });
    const r = await pool.query('UPDATE cafe_tables SET active = $2 WHERE id = $1 RETURNING number', [id, active]);
    if (!r.rowCount) return res.status(404).json({ error: 'not_found', message: 'Table not found' });
    audit(req.user.id, active ? 'table_activated' : 'table_deactivated', { number: r.rows[0].number });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

staffRouter.post('/tables/:id/regenerate', requireAuth('administrator'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'bad_request', message: 'Invalid request' });
    const r = await pool.query('UPDATE cafe_tables SET qr_token = $2 WHERE id = $1 RETURNING number', [id, newToken()]);
    if (!r.rowCount) return res.status(404).json({ error: 'not_found', message: 'Table not found' });
    audit(req.user.id, 'qr_token_replaced', { number: r.rows[0].number });
    res.json({ ok: true });
  } catch (e) { next(e); }
});