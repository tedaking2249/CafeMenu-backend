import fs from 'node:fs';
import { pool } from './db.js';

const dir = new URL('./', import.meta.url);
const files = fs.readdirSync(dir)
  .filter((f) => /^schema.*\.sql$/.test(f))
  .sort((a, b) => (a === 'schema.sql' ? -1 : b === 'schema.sql' ? 1 : a.localeCompare(b)));

for (const f of files) {
  await pool.query(fs.readFileSync(new URL(f, dir), 'utf8'));
  console.log('Applied ' + f);
}
console.log('Schema ready.');
await pool.end();