import { pool } from './db.js';

const { rows } = await pool.query('SELECT username, role, active FROM users ORDER BY role, username');
if (!rows.length) console.log('No staff accounts yet.');
else console.table(rows.map((r) => ({ username: r.username, role: r.role, active: r.active ? 'yes' : 'no' })));
await pool.end();