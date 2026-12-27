import express from 'express';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';

const TZ = 'Africa/Addis_Ababa';
const DEN = ['200', '100', '50', '10', '5', '1', 'coins'];

export const drawerRouter = express.Router();
const staff = requireAuth('cashier', 'administrator');
const admin = requireAuth('administrator');

const bad = (res, message) => res.status(400).json({ error: 'bad_request', message });
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const addDays = (s, n) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};
const validDate = (s) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

// Addis Ababa calendar day for the date in $1
const inDay = (col) =>
  `${col} >= $1::date::timestamp AT TIME ZONE '${TZ}' AND ${col} < ($1::date + 1)::timestamp AT TIME ZONE '${TZ}'`;

async function liveFigures(date) {
  const [pay, unp] = await Promise.all([
    pool.query(
      `SELECT method,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'payment' AND voided_at IS NULL), 0)::float AS paid,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'refund'), 0)::float AS refunds,
              (COUNT(*) FILTER (WHERE kind = 'payment' AND voided_at IS NULL))::int AS n,
              (COUNT(*) FILTER (WHERE kind = 'refund'))::int AS refund_count
       FROM payments WHERE ${inDay('created_at')} GROUP BY method ORDER BY method`,
      [date]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(total), 0)::float AS amount
       FROM orders WHERE payment_status = 'unpaid' AND status <> 'cancelled' AND ${inDay('created_at')}`,
      [date]
    ),
  ]);
  const cash = pay.rows.find((r) => r.method === 'cash') || { paid: 0, refunds: 0, n: 0, refund_count: 0 };
  return {
    cashSales: cash.paid,
    cashRefunds: cash.refunds,
    cashPayments: cash.n,
    cashRefundCount: cash.refund_count,
    other: pay.rows.filter((r) => r.method !== 'cash').map((r) => ({ method: r.method, paid: r.paid, refunds: r.refunds, n: r.n })),
    unpaidOrders: unp.rows[0].n,
    unpaidAmount: unp.rows[0].amount,
  };
}

const CLOSE_SQL =
  `SELECT c.id, to_char(c.business_date, 'YYYY-MM-DD') AS business_date,
          c.opening_float::float AS opening_float, c.cash_sales::float AS cash_sales, c.cash_refunds::float AS cash_refunds,
          c.expected_cash::float AS expected_cash, c.counted_cash::float AS counted_cash, c.difference::float AS difference,
          c.deposit::float AS deposit, c.other_methods, c.breakdown, c.unpaid_orders, c.note, c.created_at,
          u.username AS closed_by
   FROM cash_closeouts c LEFT JOIN users u ON u.id = c.closed_by`;

drawerRouter.get('/drawer', staff, async (req, res, next) => {
  try {
    const t = today();
    const date = String(req.query.date || t);
    if (!validDate(date) || date > t || date < addDays(t, -60)) return bad(res, 'Choose a date from the last 60 days');
    const [closed, prev, live] = await Promise.all([
      pool.query(`${CLOSE_SQL} WHERE c.business_date = $1::date`, [date]),
      pool.query(
        `SELECT (counted_cash - deposit)::float AS float_left FROM cash_closeouts
         WHERE business_date < $1::date ORDER BY business_date DESC LIMIT 1`, [date]),
      liveFigures(date),
    ]);
    res.json({ date, today: t, closeout: closed.rows[0] || null, suggestedFloat: prev.rows[0]?.float_left ?? 0, live });
  } catch (e) { next(e); }
});

drawerRouter.post('/drawer/close', staff, async (req, res, next) => {
  try {
    const b = req.body || {};
    const t = today();
    const date = String(b.date || t);
    if (!validDate(date) || date > t || date < addDays(t, -7)) return bad(res, 'You can close the drawer for today or the last 7 days');
    const money = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 && n <= 100000000 ? r2(n) : null; };
    const opening = money(b.openingFloat ?? 0);
    const counted = money(b.counted);
    const deposit = money(b.deposit ?? 0);
    if (opening === null) return bad(res, 'Enter a valid opening float');
    if (counted === null) return bad(res, 'Enter the counted cash');
    if (deposit === null || deposit > counted) return bad(res, 'Cash taken out can’t be more than the counted cash');
    const note = String(b.note ?? '').trim().slice(0, 300);
    const breakdown = {};
    if (b.breakdown && typeof b.breakdown === 'object') {
      for (const k of DEN) {
        const n = Number(b.breakdown[k]);
        if (Number.isFinite(n) && n > 0 && n < 100000000) breakdown[k] = n;
      }
    }

    const live = await liveFigures(date);
    const expected = r2(opening + live.cashSales - live.cashRefunds);
    const diff = r2(counted - expected);
    if (diff !== 0 && note.length < 3) return bad(res, 'The count doesn’t match. Add a short note to explain the difference.');

    const ins = await pool.query(
      `INSERT INTO cash_closeouts(business_date, opening_float, cash_sales, cash_refunds, expected_cash, counted_cash,
                                  difference, deposit, other_methods, breakdown, unpaid_orders, note, closed_by)
       VALUES($1::date,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13)
       ON CONFLICT (business_date) DO NOTHING RETURNING id`,
      [date, opening, live.cashSales, live.cashRefunds, expected, counted, diff, deposit,
        JSON.stringify(live.other), JSON.stringify(breakdown), live.unpaidOrders, note, req.user.id]
    );
    if (!ins.rowCount) return res.status(409).json({ error: 'conflict', message: 'This day was already closed by someone else.' });
    audit(req.user.id, 'drawer_closed', { date, expected, counted, difference: diff });
    res.status(201).json({ ok: true });
  } catch (e) { next(e); }
});

drawerRouter.delete('/drawer/:id', admin, async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: 'not_found', message: 'Close-out not found' });
    const r = await pool.query(`DELETE FROM cash_closeouts WHERE id = $1 RETURNING to_char(business_date, 'YYYY-MM-DD') AS d`, [id]);
    if (!r.rowCount) return res.status(404).json({ error: 'not_found', message: 'Close-out not found' });
    audit(req.user.id, 'drawer_reopened', { date: r.rows[0].d });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

drawerRouter.get('/drawer-history', admin, async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`${CLOSE_SQL} ORDER BY c.business_date DESC LIMIT 60`);
    res.json({ history: rows.map((r) => ({
      id: r.id, business_date: r.business_date, expected_cash: r.expected_cash, counted_cash: r.counted_cash,
      difference: r.difference, deposit: r.deposit, closed_by: r.closed_by, created_at: r.created_at,
    })) });
  } catch (e) { next(e); }
});