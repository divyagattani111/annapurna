-- Migration 0023: Godown Stock Ledger, Replacement Links, and Morning ITC Stock Sync
ALTER TABLE products ADD COLUMN IF NOT EXISTS replaces_product_id uuid REFERENCES products(id);
ALTER TABLE products ADD COLUMN IF NOT EXISTS latest_mrp numeric(18, 2);

CREATE TABLE IF NOT EXISTS stock_sync_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org uuid NOT NULL REFERENCES organizations(id),
  business_date date NOT NULL,
  source_filename text,
  as_on_date text,
  warehouse text,
  total_items integer NOT NULL DEFAULT 0,
  new_products_linked integer NOT NULL DEFAULT 0,
  new_products_created integer NOT NULL DEFAULT 0,
  mrp_changes_count integer NOT NULL DEFAULT 0,
  actor text NOT NULL REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org uuid NOT NULL REFERENCES organizations(id),
  product_id uuid NOT NULL REFERENCES products(id),
  movement_type text NOT NULL CHECK (
    movement_type IN (
      'opening',
      'morning_sync',
      'purchase_inward',
      'bill_dispatch',
      'bill_reversal',
      'return_inward',
      'return_reversal',
      'adjustment',
      'damage_update'
    )
  ),
  business_date date NOT NULL,
  qty_pac numeric(24, 8) NOT NULL DEFAULT 0,
  damage_qty_pac numeric(24, 8) NOT NULL DEFAULT 0,
  mrp numeric(18, 2),
  document_id uuid REFERENCES documents(id),
  sync_batch_id uuid REFERENCES stock_sync_batches(id),
  note text,
  actor text NOT NULL REFERENCES "user"(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stock_movements_org_product_idx ON stock_movements (org, product_id, business_date);
CREATE INDEX IF NOT EXISTS stock_movements_org_doc_idx ON stock_movements (org, document_id);
CREATE INDEX IF NOT EXISTS stock_sync_batches_org_date_idx ON stock_sync_batches (org, business_date);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'stock_movements_immutable') THEN
    CREATE TRIGGER stock_movements_immutable BEFORE UPDATE OR DELETE ON stock_movements FOR EACH ROW EXECUTE FUNCTION immutable_financial();
  END IF;
END $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ledger_app') THEN
    GRANT SELECT, INSERT ON TABLE stock_sync_batches TO ledger_app;
    GRANT SELECT, INSERT ON TABLE stock_movements TO ledger_app;
  END IF;
END $$;
