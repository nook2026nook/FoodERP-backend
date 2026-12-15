-- ============================================================================
-- FoodTrace ERP - 022: Amazon file mode, part 2 (Vendor Central "Export PO items to CSV")
-- ============================================================================
-- Adds what only the file has. Reused columns: accepted_qty, external_id, net_cost, currency.
-- Idempotent. No existing row changes (source stays NULL for POs that came from the API
-- before this migration; the API sync sets 'api' from now on).
-- ============================================================================

ALTER TABLE amazon_purchase_orders ADD COLUMN IF NOT EXISTS vc_status TEXT;
ALTER TABLE amazon_purchase_orders ADD COLUMN IF NOT EXISTS source VARCHAR(10);
ALTER TABLE amazon_purchase_orders ADD COLUMN IF NOT EXISTS vc_imported_at TIMESTAMPTZ;
ALTER TABLE amazon_purchase_orders DROP CONSTRAINT IF EXISTS amazon_purchase_orders_source_check;
ALTER TABLE amazon_purchase_orders ADD CONSTRAINT amazon_purchase_orders_source_check
    CHECK (source IS NULL OR source IN ('api','file'));

ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS product_name TEXT;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS external_id_type VARCHAR(20);
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS availability TEXT;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS asn_qty INTEGER;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS received_qty INTEGER;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS cancelled_qty INTEGER;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS remaining_qty INTEGER;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS expected_date DATE;
ALTER TABLE amazon_po_items ADD COLUMN IF NOT EXISTS vc_imported_at TIMESTAMPTZ;
-- No checks on the quantities: real Vendor Central data has received above accepted.
