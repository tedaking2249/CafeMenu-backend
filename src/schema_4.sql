CREATE TABLE IF NOT EXISTS menu_images (
  id SERIAL PRIMARY KEY,
  item_id INT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_menu_images_item ON menu_images(item_id);