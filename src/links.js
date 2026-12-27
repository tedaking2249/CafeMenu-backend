import { pool } from './db.js';

const base = process.env.MENU_BASE || 'http://localhost:5173';
const { rows } = await pool.query('SELECT number, qr_token, active FROM cafe_tables ORDER BY number');
if (!rows.length) console.log('No tables yet. Add one in the staff app (Tables and QR).');
for (const r of rows) console.log(`Table ${r.number}${r.active ? '' : ' (inactive)'}: ${base}/?t=${r.qr_token}`);
await pool.end();