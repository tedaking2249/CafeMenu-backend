import 'dotenv/config';
import pg from 'pg';

const raw = process.env.DATABASE_URL;
if (!raw) {
  console.error('DATABASE_URL is missing in server/.env');
  process.exit(1);
}

// Neon adds sslmode and channel_binding to the URL; we set SSL explicitly instead.
let connectionString;
try {
  const url = new URL(raw);
  url.searchParams.delete('sslmode');
  url.searchParams.delete('channel_binding');
  connectionString = url.toString();
} catch {
  console.error('DATABASE_URL in server/.env is not a valid connection string.');
  process.exit(1);
}

export const pool = new pg.Pool({
  connectionString,
  ssl: { rejectUnauthorized: true },
  max: 10,
  idleTimeoutMillis: 600000, // keep connections open for 10 minutes
  connectionTimeoutMillis: 20000, // Neon may need a few seconds to wake up
  keepAlive: true,
  keepAliveInitialDelayMillis: 10000,
});

// A dropped idle connection must not crash the server.
pool.on('error', (e) => console.error('Idle database connection error:', e.message));

// Opens several connections up front so the first customers don't pay for the handshakes.
export async function warmUp(n = 4) {
  const t = Date.now();
  try {
    await Promise.all(Array.from({ length: n }, () => pool.query('SELECT 1')));
    console.log(`Database warm (${n} connections) in ${Date.now() - t} ms`);
  } catch (e) {
    console.error('Database warm-up failed:', e.message);
  }
}

// Neon suspends idle databases after a few minutes. A small ping keeps it awake during opening hours.
export function startKeepWarm() {
  const mode = String(process.env.KEEP_WARM || '6-23').trim().toLowerCase();
  if (mode === 'off' || mode === 'false') { console.log('Keep-warm is off.'); return; }
  let from = 6, to = 23;
  if (mode === 'always') { from = 0; to = 24; }
  else {
    const m = mode.match(/^(\d{1,2})-(\d{1,2})$/);
    if (m) { from = Number(m[1]); to = Number(m[2]); }
  }
  const inWindow = () => {
    const h = Number(new Date().toLocaleString('en-GB', { hour: 'numeric', hour12: false, timeZone: 'Africa/Addis_Ababa' })) % 24;
    return from <= to ? h >= from && h < to : h >= from || h < to;
  };
  const tick = () => {
    if (!inWindow()) return;
    Promise.all([1, 2, 3].map(() => pool.query('SELECT 1'))).catch(() => {});
  };
  setInterval(tick, 4 * 60 * 1000).unref();
  console.log(`Keep-warm on (Addis time ${from}:00 to ${to}:00)`);
}