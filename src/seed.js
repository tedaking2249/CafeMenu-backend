import crypto from 'node:crypto';
import { pool } from './db.js';

const { rows: [{ n }] } = await pool.query('SELECT count(*)::int AS n FROM categories');
if (n === 0) {
  const cats = [
    ['Meals', 'ምግብ', 'soup'],
    ['Drinks', 'መጠጥ', 'coffee'],
    ['Desserts', 'ጣፋጭ', 'cake'],
  ];
  const ids = [];
  for (let i = 0; i < cats.length; i++) {
    const r = await pool.query(
      'INSERT INTO categories(name_en,name_am,icon,sort_order) VALUES($1,$2,$3,$4) RETURNING id',
      [...cats[i], i]
    );
    ids.push(r.rows[0].id);
  }
  const items = [
    [0, 'Shiro wot', 'ሽሮ ወጥ', 'Chickpea stew with injera', 'ሽሮ ወጥ ከእንጀራ ጋር', 150],
    [0, 'Firfir', 'ፍርፍር', 'Shredded injera in spicy sauce', 'የተፈረፈረ እንጀራ በቅመም ወጥ', 180],
    [0, 'Beef burger', 'በርገር', 'Grilled beef patty with fries', 'የበሬ ስጋ በርገር ከችፕስ ጋር', 220],
    [0, 'Pasta', 'ፓስታ', 'Tomato sauce pasta', 'ፓስታ በቲማቲም ሶስ', 160],
    [1, 'Macchiato', 'ማኪያቶ', 'Espresso with steamed milk', 'ኤስፕሬሶ ከወተት ጋር', 60],
    [1, 'Fresh juice', 'ጁስ', 'Seasonal fruit juice', 'የወቅቱ ፍራፍሬ ጁስ', 90],
    [1, 'Spris tea', 'ስፕሪስ ሻይ', 'Tea with spices', 'ሻይ ከቅመም ጋር', 35],
    [2, 'Cake slice', 'ኬክ', 'Vanilla cake slice', 'የቫኒላ ኬክ ቁራጭ', 80],
    [2, 'Fruit salad', 'የፍራፍሬ ሰላጣ', 'Mixed fresh fruits', 'የተቀላቀለ ትኩስ ፍራፍሬ', 100],
  ];
  for (const [c, en, am, den, dam, price] of items) {
    await pool.query(
      'INSERT INTO menu_items(category_id,name_en,name_am,description_en,description_am,price) VALUES($1,$2,$3,$4,$5,$6)',
      [ids[c], en, am, den, dam, price]
    );
  }
  console.log('Menu seeded.');
}

for (let t = 1; t <= 5; t++) {
  await pool.query(
    'INSERT INTO cafe_tables(number,qr_token) VALUES($1,$2) ON CONFLICT (number) DO NOTHING',
    [t, crypto.randomBytes(9).toString('hex')]
  );
}
const { rows } = await pool.query('SELECT number, qr_token FROM cafe_tables ORDER BY number');
console.log('\nTable menu links (open one in your browser):');
rows.forEach(r => console.log(`  Table ${r.number}: http://localhost:5173/?t=${r.qr_token}`));
await pool.end();