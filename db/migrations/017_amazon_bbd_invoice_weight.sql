-- ============================================================================
-- FoodTrace ERP - 017: Amazon expiry from the batch BBD; invoice # and weight on shipments
-- Carton expiry is now the batch's best before date (or typed per line), so the shelf-life
-- settings from 013 go away. Lines saved before keep their expiry and 'shelf_life' source
-- (labels may be printed); drafts get the BBD the next time they are saved or marked ready.
-- ============================================================================
ALTER TABLE amazon_carton_items DROP CONSTRAINT IF EXISTS amazon_carton_items_expiry_source_check;
ALTER TABLE amazon_carton_items ALTER COLUMN expiry_source TYPE VARCHAR(20);
ALTER TABLE amazon_carton_items ADD CONSTRAINT amazon_carton_items_expiry_source_check
    CHECK (expiry_source IN ('best_before', 'manual', 'shelf_life'));

ALTER TABLE recipes DROP CONSTRAINT IF EXISTS recipes_shelf_life_days_check;
ALTER TABLE recipes DROP COLUMN IF EXISTS shelf_life_days;
DELETE FROM app_settings WHERE key = 'amazon_default_shelf_life_days';

-- Shipment reference ID / BOL = the QuickBooks invoice number (e.g. 1529).
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS invoice_number TEXT;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS estimated_weight_lbs NUMERIC(10,2)
    CHECK (estimated_weight_lbs IS NULL OR estimated_weight_lbs >= 0);
