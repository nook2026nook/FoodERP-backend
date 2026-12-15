-- ============================================================================
-- FoodTrace ERP - 021: Amazon file mode (Vendor Central "shipment details" export)
-- ============================================================================
-- Fields that only exist in the Vendor Central file, plus the raw rows and import time.
-- Existing columns are reused: arn, carrier (carrier name), carrier_scac, mode,
-- requested_pickup_date, estimated_delivery_date, estimated_weight_lbs.
-- Idempotent. No existing row changes.
-- ============================================================================

ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS vc_status TEXT;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS vc_asn VARCHAR(50);
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS scheduled_pickup_date DATE;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS total_cartons_vc INTEGER;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS total_volume_cuft NUMERIC(10,3);
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS vc_import JSONB;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS vc_imported_at TIMESTAMPTZ;

ALTER TABLE amazon_shipments DROP CONSTRAINT IF EXISTS amazon_shipments_total_cartons_vc_check;
ALTER TABLE amazon_shipments ADD CONSTRAINT amazon_shipments_total_cartons_vc_check
    CHECK (total_cartons_vc IS NULL OR total_cartons_vc >= 0);
ALTER TABLE amazon_shipments DROP CONSTRAINT IF EXISTS amazon_shipments_total_volume_cuft_check;
ALTER TABLE amazon_shipments ADD CONSTRAINT amazon_shipments_total_volume_cuft_check
    CHECK (total_volume_cuft IS NULL OR total_volume_cuft >= 0);

-- A re-import looks the shipment up by ARN.
CREATE INDEX IF NOT EXISTS idx_amazon_shipments_arn ON amazon_shipments (arn) WHERE arn IS NOT NULL;

-- 'file' (Vendor Central exports) or 'api' (SP-API). Not seeded: unset = 'api' when the keys are set, else 'file'.
