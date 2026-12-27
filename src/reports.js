import express from 'express';
import PDFDocument from 'pdfkit';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';

export const reportsRouter = express.Router();
const admin = requireAuth('administrator');
const TZ = 'Africa/Addis_Ababa';
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const bad = (res, message) => res.status(400).json({ error: 'bad_request', message });
const round2 = (n) => Math.round(n * 100) / 100;
const todayAddis = () => new Date().toLocaleDateString('en-CA', { timeZone: TZ });
const dayNum = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
const addDays = (s, n) => { const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10); };
const validDate = (s) => {
  if (!DATE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};

function parseRange(q) {
  const from = String(q.from || todayAddis());
  const to = String(q.to || from);
  if (!validDate(from) || !validDate(to)) return { error: 'Enter valid dates' };
  if (from > to) return { error: 'The start date must not be after the end date' };
  if (dayNum(to) - dayNum(from) > 365) return { error: 'Choose a range of one year or less' };
  return { from, to };
}

// Addis Ababa calendar days: $1 = first day, $2 = last day (both included)
const inRange = (col) =>
  `${col} >= $1::date::timestamp AT TIME ZONE '${TZ}' AND ${col} < ($2::date + 1)::timestamp AT TIME ZONE '${TZ}'`;

async function summary(from, to, txLimit) {
  const args = [from, to];
  const paidInRange =
    `EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.kind = 'payment' AND p.voided_at IS NULL AND ${inRange('p.created_at')})`;
  const itemsBase =
    `FROM order_items oi
     JOIN orders o ON o.id = oi.order_id AND o.payment_status = 'paid'
     JOIN menu_items m ON m.id = oi.item_id
     LEFT JOIN categories c ON c.id = m.category_id
     WHERE ${paidInRange}`;

  const [tot, unp, cats, items, methods, days, tx] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE kind = 'payment' AND voided_at IS NULL), 0)::float AS paid,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'refund'), 0)::float AS refunds,
              (COUNT(DISTINCT order_id) FILTER (WHERE kind = 'payment' AND voided_at IS NULL))::int AS paid_orders,
              (COUNT(*) FILTER (WHERE kind = 'refund'))::int AS refund_count
       FROM payments WHERE ${inRange('created_at')}`, args),
    pool.query(
      `SELECT COUNT(*)::int AS n, COALESCE(SUM(total), 0)::float AS amount
       FROM orders o WHERE payment_status = 'unpaid' AND status <> 'cancelled' AND ${inRange('o.created_at')}`, args),
    pool.query(
      `SELECT COALESCE(c.name_en, 'Uncategorized') AS name, SUM(oi.quantity)::int AS qty,
              SUM(oi.unit_price * oi.quantity)::float AS sales
       ${itemsBase} GROUP BY c.id, c.name_en ORDER BY sales DESC`, args),
    pool.query(
      `SELECT oi.name_en, SUM(oi.quantity)::int AS qty, SUM(oi.unit_price * oi.quantity)::float AS sales
       ${itemsBase} GROUP BY oi.item_id, oi.name_en ORDER BY qty DESC, sales DESC LIMIT 10`, args),
    pool.query(
      `SELECT method,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'payment' AND voided_at IS NULL), 0)::float AS paid,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'refund'), 0)::float AS refunds,
              (COUNT(*) FILTER (WHERE kind = 'payment' AND voided_at IS NULL))::int AS n
       FROM payments WHERE ${inRange('created_at')} GROUP BY method ORDER BY paid DESC`, args),
    pool.query(
      `SELECT to_char(created_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD') AS day,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'payment' AND voided_at IS NULL), 0)::float AS paid,
              COALESCE(SUM(amount) FILTER (WHERE kind = 'refund'), 0)::float AS refunds,
              (COUNT(DISTINCT order_id) FILTER (WHERE kind = 'payment' AND voided_at IS NULL))::int AS orders
       FROM payments WHERE ${inRange('created_at')} GROUP BY 1 ORDER BY 1`, args),
    pool.query(
      `SELECT p.id, p.kind, p.method, p.amount::float AS amount, p.reference, p.reason, p.created_at,
              o.order_number, t.number AS table_number, u.username AS staff
       FROM payments p
       JOIN orders o ON o.id = p.order_id
       JOIN cafe_tables t ON t.id = o.table_id
       LEFT JOIN users u ON u.id = p.user_id
       WHERE p.voided_at IS NULL AND ${inRange('p.created_at')}
       ORDER BY p.created_at DESC LIMIT $3`, [from, to, txLimit + 1]),
  ]);

  const t = tot.rows[0];
  return {
    from, to,
    totals: {
      paid: t.paid,
      refunds: t.refunds,
      net: round2(t.paid - t.refunds),
      paidOrders: t.paid_orders,
      refundCount: t.refund_count,
      unpaidOrders: unp.rows[0].n,
      unpaidAmount: unp.rows[0].amount,
      avgOrder: t.paid_orders ? round2(t.paid / t.paid_orders) : 0,
    },
    categories: cats.rows,
    topItems: items.rows,
    methods: methods.rows,
    days: days.rows,
    transactions: tx.rows.slice(0, txLimit),
    transactionsTruncated: tx.rows.length > txLimit,
  };
}

reportsRouter.get('/dashboard', admin, async (req, res, next) => {
  try {
    const r = parseRange(req.query);
    if (r.error) return bad(res, r.error);
    res.json({ ...(await summary(r.from, r.to, 15)), today: todayAddis() });
  } catch (e) { next(e); }
});

// ---------- PDF ----------
const METHOD = { cash: 'Cash', telebirr: 'Telebirr', cbe_birr: 'CBE Birr', bank_transfer: 'Bank transfer', card: 'Card' };
const money = (n) => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtDate = (s) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
};
const stamp = (d) =>
  new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: TZ });

function buildPdf(res, s, by) {
  const doc = new PDFDocument({ size: 'A4', margin: 40, bufferPages: true, info: { Title: 'Cafeteria sales report' } });
  doc.pipe(res);
  const X = 40;
  const W = doc.page.width - 80;
  const bottom = () => doc.page.height - doc.page.margins.bottom;
  const ensure = (h) => { if (doc.y + h > bottom()) doc.addPage(); };

  const heading = (text) => {
    ensure(60);
    doc.moveDown(0.9);
    doc.font('Helvetica-Bold').fontSize(12).fillColor('#26215C').text(text, X, doc.y);
    doc.moveDown(0.4);
  };

  const table = (cols, rows) => {
    const rowH = 18;
    const head = () => {
      ensure(rowH * 2);
      const y = doc.y;
      doc.rect(X, y, W, rowH).fill('#EEEDFE');
      doc.fillColor('#26215C').font('Helvetica-Bold').fontSize(9);
      let x = X;
      for (const c of cols) {
        doc.text(c.label, x + 4, y + 5, { width: c.w - 8, align: c.align || 'left', lineBreak: false });
        x += c.w;
      }
      doc.y = y + rowH;
    };
    head();
    rows.forEach((row, idx) => {
      if (doc.y + rowH > bottom()) { doc.addPage(); head(); }
      const y = doc.y;
      if (idx % 2) doc.rect(X, y, W, rowH).fill('#F7F7FC');
      doc.fillColor('#222222').font('Helvetica').fontSize(9);
      let x = X;
      cols.forEach((c, i) => {
        doc.text(String(row[i] ?? ''), x + 4, y + 5, { width: c.w - 8, align: c.align || 'left', lineBreak: false, ellipsis: true });
        x += c.w;
      });
      doc.y = y + rowH;
    });
    if (!rows.length) {
      doc.fillColor('#666666').font('Helvetica').fontSize(9).text('No data for this period.', X + 4, doc.y + 4, { lineBreak: false });
      doc.y += 22;
    }
    doc.x = X;
  };

  const stat = (label, value, x, y, w, color) => {
    doc.roundedRect(x, y, w, 46, 6).fill('#F4F3FE');
    doc.fillColor('#6b6894').font('Helvetica').fontSize(8).text(label, x + 10, y + 8, { width: w - 20, lineBreak: false });
    doc.fillColor(color || '#26215C').font('Helvetica-Bold').fontSize(14).text(value, x + 10, y + 23, { width: w - 20, lineBreak: false });
  };

  const period = s.from === s.to ? fmtDate(s.from) : `${fmtDate(s.from)} to ${fmtDate(s.to)}`;
  doc.font('Helvetica-Bold').fontSize(20).fillColor('#26215C').text('Cafeteria sales report', X, 40);
  doc.font('Helvetica').fontSize(11).fillColor('#333333').text(`Period: ${period}`, X, doc.y + 4);
  doc.fontSize(9).fillColor('#777777').text(
    `Generated ${new Date().toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: TZ })} (Addis Ababa time) by ${by}`,
    X, doc.y + 3);
  doc.moveDown(0.8);

  const t = s.totals;
  const gap = 10;
  const bw = (W - gap * 2) / 3;
  let y = doc.y;
  stat('NET COLLECTED SALES (ETB)', money(t.net), X, y, bw, '#0F6E56');
  stat('PAID SALES (ETB)', money(t.paid), X + bw + gap, y, bw);
  stat(`REFUNDS (${t.refundCount})`, money(t.refunds), X + (bw + gap) * 2, y, bw, '#A32D2D');
  y += 54;
  stat('PAID ORDERS', String(t.paidOrders), X, y, bw);
  stat('AVERAGE ORDER VALUE (ETB)', money(t.avgOrder), X + bw + gap, y, bw);
  stat(`UNPAID ORDERS (${money(t.unpaidAmount)} ETB)`, String(t.unpaidOrders), X + (bw + gap) * 2, y, bw);
  doc.y = y + 54;
  doc.x = X;

  heading('Payments by method');
  table(
    [{ label: 'Method', w: 140 }, { label: 'Payments', w: 70, align: 'right' }, { label: 'Collected (ETB)', w: 100, align: 'right' },
     { label: 'Refunds (ETB)', w: 100, align: 'right' }, { label: 'Net (ETB)', w: 105, align: 'right' }],
    s.methods.map((m) => [METHOD[m.method] || m.method, m.n, money(m.paid), money(m.refunds), money(m.paid - m.refunds)])
  );

  heading('Sales by food category');
  table(
    [{ label: 'Category', w: 275 }, { label: 'Items sold', w: 100, align: 'right' }, { label: 'Sales (ETB)', w: 140, align: 'right' }],
    s.categories.map((c) => [c.name, c.qty, money(c.sales)])
  );

  heading('Best-selling items');
  table(
    [{ label: 'Item', w: 275 }, { label: 'Quantity', w: 100, align: 'right' }, { label: 'Sales (ETB)', w: 140, align: 'right' }],
    s.topItems.map((i) => [i.name_en, i.qty, money(i.sales)])
  );

  if (s.from !== s.to) {
    heading('Daily breakdown');
    table(
      [{ label: 'Date', w: 135 }, { label: 'Paid orders', w: 100, align: 'right' }, { label: 'Collected (ETB)', w: 100, align: 'right' },
       { label: 'Refunds (ETB)', w: 90, align: 'right' }, { label: 'Net (ETB)', w: 90, align: 'right' }],
      s.days.map((d) => [fmtDate(d.day), d.orders, money(d.paid), money(d.refunds), money(d.paid - d.refunds)])
    );
  }

  heading('Transaction summary');
  table(
    [{ label: 'Time', w: 85 }, { label: 'Type', w: 60 }, { label: 'Order', w: 55 }, { label: 'Table', w: 45 },
     { label: 'Method', w: 85 }, { label: 'Amount (ETB)', w: 90, align: 'right' }, { label: 'Staff', w: 95 }],
    s.transactions.map((x) => [
      stamp(x.created_at), x.kind === 'refund' ? 'Refund' : 'Payment', '#' + x.order_number, x.table_number === 0 ? "Take" : x.table_number,
      METHOD[x.method] || x.method, (x.kind === 'refund' ? '-' : '') + money(x.amount), x.staff || '-',
    ])
  );

  doc.moveDown(1);
  ensure(60);
  doc.font('Helvetica').fontSize(8).fillColor('#777777').text(
    'Notes: Daily totals use Addis Ababa local time and are based on the time each payment or refund was recorded. ' +
    'Unpaid orders are excluded from collected sales. Category and best-seller figures exclude refunded orders. ' +
    (s.transactionsTruncated ? 'The transaction list shows the most recent 500 entries only.' : ''),
    X, doc.y, { width: W });

  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i++) {
    doc.switchToPage(i);
    const mb = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    doc.fillColor('#888888').font('Helvetica').fontSize(8)
      .text(`Page ${i + 1} of ${range.count}`, X, doc.page.height - 28, { width: W, align: 'center', lineBreak: false });
    doc.page.margins.bottom = mb;
  }
  doc.end();
}

reportsRouter.get('/reports/pdf', admin, async (req, res, next) => {
  try {
    const r = parseRange(req.query);
    if (r.error) return bad(res, r.error);
    const s = await summary(r.from, r.to, 500);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="sales-report-${r.from}_to_${r.to}.pdf"`);
    buildPdf(res, s, req.user.username);
    audit(req.user.id, 'report_generated', { from: r.from, to: r.to });
  } catch (e) {
    if (res.headersSent) res.destroy(); else next(e);
  }
});

// ---------- Order history and search ----------
reportsRouter.get('/orders/search', requireAuth('administrator', 'cashier'), async (req, res, next) => {
  try {
    const q = req.query;
    const orderNo = String(q.order || '').replace('#', '').trim();
    const tableNo = String(q.table || '').trim();
    const payment = String(q.payment || '');
    const status = String(q.status || '');
    if (orderNo && !/^\d{1,9}$/.test(orderNo)) return bad(res, 'Order number must be a number');
    if (tableNo && !/^\d{1,4}$/.test(tableNo)) return bad(res, 'Table must be a number');
    if (payment && !['unpaid', 'paid', 'refunded'].includes(payment)) return bad(res, 'Invalid payment status');
    if (status && !['received', 'preparing', 'ready', 'served', 'cancelled'].includes(status)) return bad(res, 'Invalid order status');
    const page = Math.min(10000, Math.max(1, parseInt(q.page, 10) || 1));

    const vals = [];
    const w = [];
    const p = (v) => { vals.push(v); return `$${vals.length}`; };

    if (orderNo) {
      w.push(`o.order_number = ${p(Number(orderNo))}`);
    } else {
      const t = todayAddis();
      const r = parseRange({ from: q.from || addDays(t, -29), to: q.to || t });
      if (r.error) return bad(res, r.error);
      w.push(`o.created_at >= ${p(r.from)}::date::timestamp AT TIME ZONE '${TZ}'`);
      w.push(`o.created_at < (${p(r.to)}::date + 1)::timestamp AT TIME ZONE '${TZ}'`);
    }
    if (tableNo) w.push(`t.number = ${p(Number(tableNo))}`);
    if (payment) w.push(`o.payment_status = ${p(payment)}`);
    if (status) w.push(`o.status = ${p(status)}`);

    const fromSql = `FROM orders o JOIN cafe_tables t ON t.id = o.table_id WHERE ${w.join(' AND ')}`;
    const count = await pool.query(`SELECT COUNT(*)::int AS n, COALESCE(SUM(o.total), 0)::float AS amount ${fromSql}`, vals);
    const { rows: orders } = await pool.query(
      `SELECT o.id, o.order_number, o.status, o.payment_status, o.total::float AS total, o.created_at, t.number AS table_number, o.order_type, o.customer_name, o.customer_phone
       ${fromSql} ORDER BY o.created_at DESC LIMIT 50 OFFSET ${(page - 1) * 50}`, vals);

    const ids = orders.map((o) => o.id);
    const items = ids.length
      ? (await pool.query(
          `SELECT order_id, name_en, name_am, quantity, unit_price::float AS unit_price, note
           FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY id`, [ids])).rows
      : [];
    const pays = ids.length
      ? (await pool.query(
          `SELECT order_id, kind, method, amount::float AS amount, reference, reason, created_at
           FROM payments WHERE order_id = ANY($1::uuid[]) AND voided_at IS NULL ORDER BY created_at`, [ids])).rows
      : [];
    const itemsBy = {}, paysBy = {};
    for (const i of items) (itemsBy[i.order_id] ||= []).push(i);
    for (const x of pays) (paysBy[x.order_id] ||= []).push(x);

    res.json({
      orders: orders.map((o) => ({ ...o, items: itemsBy[o.id] || [], payments: paysBy[o.id] || [] })),
      total: count.rows[0].n,
      totalAmount: count.rows[0].amount,
      page,
      pages: Math.max(1, Math.ceil(count.rows[0].n / 50)),
    });
  } catch (e) { next(e); }
});