-- ============================================================================
-- FoodTrace ERP - 018: Amazon case pack, tracking per carton, delivery dates, carrier
-- Matches what the client types in Vendor Central today: single-SKU cartons of
-- units_per_case (normally 12), one UPS tracking number per carton, ship and
-- estimated delivery dates, carrier SCAC, SSCC or Amazon (AMZNCC) carton IDs.
-- ============================================================================

-- 1. Item map: UPC (12 digits, printed on the carton label) and case size, default 12.
ALTER TABLE amazon_item_map ADD COLUMN IF NOT EXISTS upc VARCHAR(12);
ALTER TABLE amazon_item_map DROP CONSTRAINT IF EXISTS amazon_item_map_upc_check;
ALTER TABLE amazon_item_map ADD CONSTRAINT amazon_item_map_upc_check CHECK (upc IS NULL OR upc ~ '^[0-9]{12}$');
UPDATE amazon_item_map SET units_per_case = 12 WHERE units_per_case IS NULL;
ALTER TABLE amazon_item_map ALTER COLUMN units_per_case SET DEFAULT 12;
ALTER TABLE amazon_item_map ALTER COLUMN units_per_case SET NOT NULL;

-- 2. Cartons: carrier tracking number, and the Amazon carton code when Amazon makes the labels.
ALTER TABLE amazon_cartons ADD COLUMN IF NOT EXISTS tracking_number VARCHAR(50);
ALTER TABLE amazon_cartons ADD COLUMN IF NOT EXISTS amazon_carton_id VARCHAR(50);
CREATE UNIQUE INDEX IF NOT EXISTS uq_amazon_cartons_amazon_carton_id ON amazon_cartons (amazon_carton_id) WHERE amazon_carton_id IS NOT NULL;

-- 3. Shipments: estimated delivery date and carrier SCAC (UPS = UPSN).
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS estimated_delivery_date DATE;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS carrier_scac VARCHAR(4) NOT NULL DEFAULT 'UPSN';
ALTER TABLE amazon_shipments DROP CONSTRAINT IF EXISTS amazon_shipments_carrier_scac_check;
ALTER TABLE amazon_shipments ADD CONSTRAINT amazon_shipments_carrier_scac_check CHECK (carrier_scac ~ '^[A-Z]{2,4}$');

-- 4. Transit days per FC: estimated delivery = ship date + days.
CREATE TABLE IF NOT EXISTS amazon_fc_transit_days (
    fc_code VARCHAR(20) PRIMARY KEY,
    days INTEGER NOT NULL CHECK (days BETWEEN 0 AND 60),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Carton ID type: SSCC (our GS1 labels) or AMZNCC (Amazon's carton labels).
INSERT INTO app_settings (key, value) VALUES ('amazon_carton_id_type', 'SSCC') ON CONFLICT (key) DO NOTHING;
