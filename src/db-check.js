import { pool } from './db.js';

const started = Date.now();
try {
  const { rows: [info] } = await pool.query(
    'SELECT current_database() AS db, current_user AS usr, version() AS v'
  );
  console.log(`Connected to Neon in ${Date.now() - started} ms`);
  console.log(`  Database : ${info.db}`);
  console.log(`  User     : ${info.usr}`);
  console.log(`  Server   : ${info.v.split(',')[0]}`);

  const { rows } = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
  );
  console.log(rows.length
    ? `  Tables   : ${rows.map((r) => r.table_name).join(', ')}`
    : '  Tables   : none yet (run: npm --prefix server run migrate)');
  await pool.end();
} catch (e) {
  console.error('Connection failed:', e.message);
  console.error('Check the connection string in server/.env, and that your Neon project is active.');
  process.exit(1);
}