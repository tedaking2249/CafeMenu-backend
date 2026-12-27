import { pool } from './db.js';

await pool.query(`CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
)`);

const name = String(process.env.WIFI_NAME || '').trim();
const pw = String(process.env.WIFI_PW || '');

if (name) {
  if (Buffer.byteLength(name) > 32) { console.error('The Wi-Fi name is too long (32 characters at most).'); process.exit(1); }
  if (pw && (pw.length < 8 || pw.length > 63)) { console.error('A Wi-Fi password needs 8 to 63 characters (or leave it empty for an open network).'); process.exit(1); }
  const rows = {
    wifi_enabled: 'true', wifi_name: name, wifi_password: pw, wifi_security: pw ? 'WPA' : 'nopass',
  };
  for (const [k, v] of Object.entries(rows)) {
    await pool.query(
      `INSERT INTO settings(key, value) VALUES($1,$2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, v]);
  }
  console.log('Saved Wi-Fi settings.');
}

const { rows } = await pool.query("SELECT key, value FROM settings WHERE key LIKE 'wifi_%'");
const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
console.log('DB wifi_enabled  : ' + (s.wifi_enabled ?? '(not set)'));
console.log('DB wifi_name     : ' + (s.wifi_name || '(empty)'));
console.log('DB wifi_security : ' + (s.wifi_security ?? '(not set)'));
console.log('DB wifi_password : ' + (s.wifi_password ? '*'.repeat(Math.min(12, s.wifi_password.length)) + ' (' + s.wifi_password.length + ' characters)' : '(empty)'));

const o = await pool.query('SELECT id, order_number FROM orders ORDER BY created_at DESC LIMIT 1');
console.log('LATEST_ORDER_ID=' + (o.rows[0] ? o.rows[0].id : ''));
await pool.end();