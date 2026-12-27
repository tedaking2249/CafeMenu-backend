import bcrypt from 'bcryptjs';
import { pool } from './db.js';

const username = String(process.env.NEW_USER || '').trim().toLowerCase();
const password = String(process.env.NEW_PW || '');
const role = String(process.env.NEW_ROLE || '');
const fullName = String(process.env.NEW_NAME || username);

if (!/^[a-z0-9._-]{3,30}$/.test(username) || password.length < 8 || !['administrator', 'cashier', 'kitchen', 'waiter'].includes(role)) {
  console.error('Invalid input. Username: 3-30 letters, numbers, dot, dash or underscore. Password: at least 8 characters.');
  process.exit(1);
}

const hash = await bcrypt.hash(password, 10);
await pool.query(
  `INSERT INTO users(username, full_name, password_hash, role)
   VALUES($1,$2,$3,$4)
   ON CONFLICT (username) DO UPDATE
   SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role, full_name = EXCLUDED.full_name, active = TRUE`,
  [username, fullName, hash, role]
);
console.log(`Saved ${role} account "${username}".`);
await pool.end();