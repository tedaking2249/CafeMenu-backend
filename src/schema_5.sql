CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_feedback (
  order_id UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  service_stars INT CHECK (service_stars BETWEEN 1 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS item_ratings (
  id BIGSERIAL PRIMARY KEY,
  order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id INT NOT NULL REFERENCES menu_items(id),
  stars INT NOT NULL CHECK (stars BETWEEN 1 AND 5),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_item_ratings_item ON item_ratings(item_id);
CREATE INDEX IF NOT EXISTS idx_item_ratings_created ON item_ratings(created_at);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON order_feedback(created_at);