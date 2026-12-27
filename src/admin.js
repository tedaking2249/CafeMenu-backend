import express from 'express';
import { pool } from './db.js';
import { requireAuth, audit } from './auth.js';

export const adminRouter = express.Router();
const admin = requireAuth('administrator');
const ICONS = ['soup', 'coffee', 'cake', 'utensils'];
const TAGS = ['fasting', 'vegetarian', 'spicy', 'nuts'];

const clean = (v, max) => String(v ?? '').trim().slice(0, max);

// Fasting food is plant-based, so it is always vegetarian too.
function parseTags(v) {
  const t = new Set((Array.isArray(v) ? v : []).map(String).filter((x) => TAGS.includes(x)));
  if (t.has('fasting')) t.add('vegetarian');
  return TAGS.filter((x) => t.has(x));
}

function parsePrice(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) return null;
  return Math.round(n * 100) / 100;
}

// '' means no image, null means invalid
function parseImage(v) {
  const s = clean(v, 500);
  if (!s) return '';
  return /^https:\/\/\S+$/i.test(s) ? s : null;
}

const bad = (res, message) => res.status(400).json({ error: 'bad_request', message });

adminRouter.get('/menu', admin, async (_req, res, next) => {
  try {
    const [c, i] = await Promise.all([
      pool.query('SELECT id, name_en, name_am, icon FROM categories ORDER BY sort_order, id'),
      pool.query(`SELECT id, category_id, name_en, name_am, description_en, description_am,
                  price::float AS price, available, archived, image_url, tags
                  FROM menu_items ORDER BY archived, category_id, id`),
    ]);
    res.json({ categories: c.rows, items: i.rows });
  } catch (e) { next(e); }
});

adminRouter.post('/categories', admin, async (req, res, next) => {
  try {
    const name_en = clean(req.body?.name_en, 60);
    const name_am = clean(req.body?.name_am, 60);
    const icon = ICONS.includes(req.body?.icon) ? req.body.icon : 'utensils';
    if (!name_en || !name_am) return bad(res, 'Enter the category name in English and Amharic');
    const r = await pool.query(
      `INSERT INTO categories(name_en, name_am, icon, sort_order)
       VALUES($1,$2,$3,(SELECT COALESCE(MAX(sort_order), -1) + 1 FROM categories)) RETURNING id`,
      [name_en, name_am, icon]
    );
    audit(req.user.id, 'category_created', { name: name_en });
    res.status(201).json({ id: r.rows[0].id });
  } catch (e) { next(e); }
});

adminRouter.post('/menu/items', admin, async (req, res, next) => {
  try {
    const b = req.body || {};
    const name_en = clean(b.name_en, 120);
    const name_am = clean(b.name_am, 120);
    const price = parsePrice(b.price);
    const category_id = Number(b.category_id);
    const image = parseImage(b.image_url);
    if (!name_en || !name_am) return bad(res, 'Enter the name in English and Amharic');
    if (price === null) return bad(res, 'Enter a valid price');
    if (!Number.isInteger(category_id)) return bad(res, 'Choose a category');
    if (image === null) return bad(res, 'The image link must start with https://');
    const cat = await pool.query('SELECT 1 FROM categories WHERE id = $1', [category_id]);
    if (!cat.rowCount) return bad(res, 'Choose a valid category');
    const r = await pool.query(
      `INSERT INTO menu_items(category_id, name_en, name_am, description_en, description_am, price, image_url, tags)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [category_id, name_en, name_am, clean(b.description_en, 500), clean(b.description_am, 500), price, image || null, parseTags(b.tags)]
    );
    audit(req.user.id, 'menu_item_created', { itemId: r.rows[0].id, name: name_en, price });
    res.status(201).json({ id: r.rows[0].id });
  } catch (e) { next(e); }
});

adminRouter.patch('/menu/items/:id', admin, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: 'not_found', message: 'Item not found' });
    const b = req.body || {};
    const sets = [];
    const vals = [];
    const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
    let newPrice;

    for (const k of ['name_en', 'name_am']) {
      if (k in b) {
        const v = clean(b[k], 120);
        if (!v) return bad(res, 'Names cannot be empty');
        add(k, v);
      }
    }
    for (const k of ['description_en', 'description_am']) {
      if (k in b) add(k, clean(b[k], 500));
    }
    if ('category_id' in b) {
      const v = Number(b.category_id);
      if (!Number.isInteger(v)) return bad(res, 'Choose a category');
      const cat = await pool.query('SELECT 1 FROM categories WHERE id = $1', [v]);
      if (!cat.rowCount) return bad(res, 'Choose a valid category');
      add('category_id', v);
    }
    if ('price' in b) {
      newPrice = parsePrice(b.price);
      if (newPrice === null) return bad(res, 'Enter a valid price');
    }
    for (const k of ['available', 'archived']) {
      if (k in b) {
        if (typeof b[k] !== 'boolean') return bad(res, 'Invalid request');
        add(k, b[k]);
      }
    }
    if ('tags' in b) add('tags', parseTags(b.tags));
    if ('image_url' in b) {
      const v = parseImage(b.image_url);
      if (v === null) return bad(res, 'The image link must start with https://');
      add('image_url', v || null);
    }

    await client.query('BEGIN');
    const cur = await client.query('SELECT name_en, price FROM menu_items WHERE id = $1 FOR UPDATE', [id]);
    if (!cur.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'not_found', message: 'Item not found' });
    }
    const oldPrice = Number(cur.rows[0].price);
    const priceChanged = newPrice !== undefined && newPrice !== oldPrice;
    if (priceChanged) add('price', newPrice);

    if (!sets.length) {
      await client.query('ROLLBACK');
      return res.json({ ok: true, changed: false });
    }

    vals.push(id);
    await client.query(`UPDATE menu_items SET ${sets.join(', ')}, updated_at = now() WHERE id = $${vals.length}`, vals);
    if (priceChanged) {
      await client.query(
        'INSERT INTO price_history(item_id, old_price, new_price, user_id) VALUES($1,$2,$3,$4)',
        [id, oldPrice, newPrice, req.user.id]
      );
    }
    await client.query('COMMIT');

    const name = cur.rows[0].name_en;
    if (priceChanged) audit(req.user.id, 'price_changed', { itemId: id, name, from: oldPrice, to: newPrice });
    const other = Object.keys(b).filter((k) => k !== 'price');
    if (other.length) audit(req.user.id, 'menu_item_updated', { itemId: id, name, fields: other });
    res.json({ ok: true, changed: true });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { client.release(); }
});

adminRouter.get('/price-history', admin, async (req, res, next) => {
  try {
    const hasItem = req.query.item_id !== undefined && req.query.item_id !== '';
    const itemId = hasItem ? Number(req.query.item_id) : null;
    if (hasItem && !Number.isInteger(itemId)) return bad(res, 'Invalid item');
    const { rows } = await pool.query(
      `SELECT h.id, h.item_id, m.name_en, m.name_am,
              h.old_price::float AS old_price, h.new_price::float AS new_price,
              h.created_at, u.username AS staff
       FROM price_history h
       JOIN menu_items m ON m.id = h.item_id
       LEFT JOIN users u ON u.id = h.user_id
       WHERE ($1::int IS NULL OR h.item_id = $1)
       ORDER BY h.created_at DESC LIMIT 200`,
      [itemId]
    );
    res.json({ history: rows });
  } catch (e) { next(e); }
});
// Delete a food type (category). Items in it must be moved to another category first.
adminRouter.delete('/categories/:id', admin, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(404).json({ error: 'not_found', message: 'Category not found' });
    const moveRaw = req.body && req.body.moveTo;
    const moveTo = moveRaw === undefined || moveRaw === null || moveRaw === '' ? null : Number(moveRaw);

    await client.query('BEGIN');
    const cat = await client.query('SELECT name_en FROM categories WHERE id = $1 FOR UPDATE', [id]);
    if (!cat.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'not_found', message: 'Category not found' });
    }
    const cnt = await client.query('SELECT COUNT(*)::int AS n FROM menu_items WHERE category_id = $1', [id]);
    const n = cnt.rows[0].n;
    let movedTo = null;

    if (n > 0) {
      if (moveTo === null || !Number.isInteger(moveTo) || moveTo === id) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'has_items', message: `This category has ${n} item${n === 1 ? '' : 's'}. Choose another category to move them to.` });
      }
      const dest = await client.query('SELECT name_en FROM categories WHERE id = $1', [moveTo]);
      if (!dest.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'bad_request', message: 'Choose a valid category to move the items to' });
      }
      movedTo = dest.rows[0].name_en;
      await client.query('UPDATE menu_items SET category_id = $2, updated_at = now() WHERE category_id = $1', [id, moveTo]);
    }

    await client.query('DELETE FROM categories WHERE id = $1', [id]);
    await client.query('COMMIT');
    audit(req.user.id, 'category_deleted', { name: cat.rows[0].name_en, itemsMoved: n, movedTo });
    res.json({ ok: true, moved: n });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    next(e);
  } finally { client.release(); }
});