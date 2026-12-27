import { pool } from './db.js';
const r = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'menu_items' AND column_name = 'tags'");
console.log(r.rowCount ? 'DB_TAGS=yes' : 'DB_TAGS=no');
await pool.end();