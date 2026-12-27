import express from 'express';
import { pool } from './db.js';
import { requireAuth } from './auth.js';

export const serviceRouter = express.Router();
const anyStaff = requireAuth('kitchen', 'cashier', 'administrator', 'waiter');

serviceRouter.get('/requests', anyStaff, async (_req, res, next) => {
  try {
    const [open, recent] = await Promise.all([
      pool.query(
        `SELECT r.id, r.kind, r.created_at, t.number AS table_number,
                CASE WHEN r.kind = 'bill' THEN (
                  SELECT COALESCE(SUM(o.total), 0)::float FROM orders o
                  WHERE o.table_id = r.table_id AND o.payment_status = 'unpaid' AND o.status <> 'cancelled') END AS unpaid_total,
                CASE WHEN r.kind = 'bill' THEN (
                  SELECT COUNT(*)::int FROM orders o
                  WHERE o.table_id = r.table_id AND o.payment_status = 'unpaid' AND o.status <> 'cancelled') END AS unpaid_orders
         FROM service_requests r JOIN cafe_tables t ON t.id = r.table_id
         WHERE r.status = 'open' ORDER BY r.created_at`
      ),
      pool.query(
        `SELECT r.id, r.kind, r.created_at, r.handled_at, t.number AS table_number, u.username AS handled_by
         FROM service_requests r
         JOIN cafe_tables t ON t.id = r.table_id
         LEFT JOIN users u ON u.id = r.handled_by
         WHERE r.status = 'done' AND r.handled_at > now() - interval '3 hours'
         ORDER BY r.handled_at DESC LIMIT 15`
      ),
    ]);
    res.json({ open: open.rows, recent: recent.rows });
  } catch (e) { next(e); }
});

serviceRouter.patch('/requests/:id/done', anyStaff, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: 'not_found', message: 'Request not found' });
    const r = await pool.query(
      `UPDATE service_requests SET status = 'done', handled_at = now(), handled_by = $2
       WHERE id = $1 AND status = 'open' RETURNING id`,
      [id, req.user.id]
    );
    if (!r.rowCount) return res.status(409).json({ error: 'conflict', message: 'Someone already handled this request.' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});