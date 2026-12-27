import express from 'express';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';

export const cashierRouter = express.Router();
const cash = requireAuth('cashier', 'administrator');
const METHODS = ['cash', 'telebirr', 'cbe_birr', 'bank_transfer', 'card'];
const UUID = /^[0-9a-f-]{36}$/i;

const conflict = (res) =>
  res.status(409).json({ error: 'conflict', message: 'This order was already changed by someone else. The list has been refreshed.' });

cashierRouter.get('/payments/orders', cash, async (req, res, next) => {
  try {
    const f = String(req.query.filter || 'unpaid');
    if (!['unpaid', 'paid', 'refunded'].includes(f))
      return res.status(400).json({ error: 'bad_request', message: 'Invalid filter' });
    const dir = f === 'unpaid' ? 'ASC' : 'DESC';
    const { rows: orders } = await pool.query(
      `SELECT o.id, o.order_number, o.status, o.payment_status, o.total::float AS total,
              o.created_at, t.number AS table_number, o.order_type, o.customer_name, o.customer_phone,
              p.method, p.reference, p.created_at AS paid_at
       FROM orders o
       JOIN cafe_tables t ON t.id = o.table_id
       LEFT JOIN LATERAL (
         SELECT method, reference, created_at FROM payments
         WHERE order_id = o.id AND kind = 'payment' AND voided_at IS NULL
         ORDER BY created_at DESC LIMIT 1
       ) p ON true
       WHERE o.payment_status = $1 AND ($1 <> 'unpaid' OR o.status <> 'cancelled')
       ORDER BY o.created_at ${dir} LIMIT 100`,
      [f]
    );
    const ids = orders.map((o) => o.id);
    const items = ids.length
      ? (await pool.query(
          `SELECT order_id, name_en, name_am, quantity, unit_price::float AS unit_price, note
           FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id`,
          [ids]
        )).rows
      : [];
    const by = {};
    for (const i of items) (by[i.order_id] ||= []).push(i);
    res.json({ orders: orders.map((o) => ({ ...o, items: by[o.id] || [] })) });
  } catch (e) { next(e); }
});

cashierRouter.post('/payments/orders/:id/pay', cash, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const method = String(req.body?.method || '');
    const reference = String(req.body?.reference || '').trim().slice(0, 100);
    if (!UUID.test(id)) return res.status(404).json({ error: 'not_found', message: 'Order not found' });
    if (!METHODS.includes(method))
      return res.status(400).json({ error: 'bad_request', message: 'Choose a payment method' });

    await client.query('BEGIN');
    const o = await client.query(
      `UPDATE orders SET payment_status = 'paid', updated_at = now()
       WHERE id = $1 AND payment_status = 'unpaid' AND status <> 'cancelled'
       RETURNING order_number, total`,
      [id]
    );
    if (!o.rowCount) { await client.query('ROLLBACK'); return conflict(res); }
    await client.query(
      `INSERT INTO payments(order_id, kind, method, amount, reference, user_id)
       VALUES($1,'payment',$2,$3,$4,$5)`,
      [id, method, o.rows[0].total, reference, req.user.id]
    );
    await client.query('COMMIT');
    audit(req.user.id, 'payment_recorded', { orderNumber: o.rows[0].order_number, method, amount: Number(o.rows[0].total) });
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { client.release(); }
});

cashierRouter.post('/payments/orders/:id/unpay', cash, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    if (!UUID.test(id)) return res.status(404).json({ error: 'not_found', message: 'Order not found' });

    await client.query('BEGIN');
    const o = await client.query(
      `UPDATE orders SET payment_status = 'unpaid', updated_at = now()
       WHERE id = $1 AND payment_status = 'paid'
       RETURNING order_number, total`,
      [id]
    );
    if (!o.rowCount) { await client.query('ROLLBACK'); return conflict(res); }
    await client.query(
      `UPDATE payments SET voided_at = now(), voided_by = $2
       WHERE order_id = $1 AND kind = 'payment' AND voided_at IS NULL`,
      [id, req.user.id]
    );
    await client.query('COMMIT');
    audit(req.user.id, 'payment_voided', { orderNumber: o.rows[0].order_number, amount: Number(o.rows[0].total) });
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { client.release(); }
});

cashierRouter.post('/payments/orders/:id/refund', cash, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || '').trim().slice(0, 200);
    if (!UUID.test(id)) return res.status(404).json({ error: 'not_found', message: 'Order not found' });
    if (reason.length < 3)
      return res.status(400).json({ error: 'bad_request', message: 'Enter a reason for the refund' });

    await client.query('BEGIN');
    const o = await client.query(
      `UPDATE orders SET payment_status = 'refunded', updated_at = now()
       WHERE id = $1 AND payment_status = 'paid'
       RETURNING order_number, total`,
      [id]
    );
    if (!o.rowCount) { await client.query('ROLLBACK'); return conflict(res); }
    const p = await client.query(
      `SELECT method FROM payments
       WHERE order_id = $1 AND kind = 'payment' AND voided_at IS NULL
       ORDER BY created_at DESC LIMIT 1`,
      [id]
    );
    const method = p.rows[0]?.method || 'cash';
    await client.query(
      `INSERT INTO payments(order_id, kind, method, amount, reason, user_id)
       VALUES($1,'refund',$2,$3,$4,$5)`,
      [id, method, o.rows[0].total, reason, req.user.id]
    );
    await client.query('COMMIT');
    audit(req.user.id, 'refund_processed', {
      orderNumber: o.rows[0].order_number, amount: Number(o.rows[0].total), method, reason,
    });
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { client.release(); }
});