-- ============================================================================
-- FoodTrace ERP - 015: Amazon ASN (shipment confirmation)
-- asn_payload keeps the exact JSON sent to Amazon (submitShipmentConfirmations body).
-- Party IDs: our warehouse as Amazon knows it (required to submit) and the vendor code
-- (when empty, the sellingParty of the shipment's POs is used).
-- ============================================================================
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS asn_payload JSONB;
ALTER TABLE amazon_shipments ADD COLUMN IF NOT EXISTS asn_submitted_at TIMESTAMPTZ;

INSERT INTO app_settings (key, value) VALUES ('amazon_ship_from_party_id', NULL) ON CONFLICT (key) DO NOTHING;
INSERT INTO app_settings (key, value) VALUES ('amazon_selling_party_id', NULL) ON CONFLICT (key) DO NOTHING;
