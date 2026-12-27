ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS tags TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_type TEXT NOT NULL DEFAULT 'dine_in';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_name TEXT NOT NULL DEFAULT '';
ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_phone TEXT NOT NULL DEFAULT '';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'orders_order_type_check') THEN
    ALTER TABLE orders ADD CONSTRAINT orders_order_type_check CHECK (order_type IN ('dine_in','takeaway'));
  END IF;
END $$;

-- Table number 0 is the reserved "Takeaway" counter. Its QR code opens the takeaway menu.
INSERT INTO cafe_tables(number, qr_token, active)
SELECT 0, substr(md5(random()::text || clock_timestamp()::text), 1, 18), TRUE
WHERE NOT EXISTS (SELECT 1 FROM cafe_tables WHERE number = 0);

CREATE TABLE IF NOT EXISTS service_requests (
  id BIGSERIAL PRIMARY KEY,
  table_id INT NOT NULL REFERENCES cafe_tables(id),
  kind TEXT NOT NULL CHECK (kind IN ('waiter','bill')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  handled_at TIMESTAMPTZ,
  handled_by INT REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_service_open ON service_requests(status, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_service_open ON service_requests(table_id, kind) WHERE status = 'open';

CREATE TABLE IF NOT EXISTS cash_closeouts (
  id SERIAL PRIMARY KEY,
  business_date DATE UNIQUE NOT NULL,
  opening_float NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_sales NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_refunds NUMERIC(12,2) NOT NULL DEFAULT 0,
  expected_cash NUMERIC(12,2) NOT NULL,
  counted_cash NUMERIC(12,2) NOT NULL,
  difference NUMERIC(12,2) NOT NULL,
  deposit NUMERIC(12,2) NOT NULL DEFAULT 0,
  other_methods JSONB NOT NULL DEFAULT '[]',
  breakdown JSONB NOT NULL DEFAULT '{}',
  unpaid_orders INT NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  closed_by INT REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);