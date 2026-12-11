-- ============================================================================
-- FoodTrace ERP - 014: SSCC carton labels (GS1)
-- SSCC = extension digit + GS1 company prefix + serial reference + check digit.
-- Serial references come from a sequence, so a number is never issued twice,
-- not even after a rollback, a cancelled shipment or a replaced carton plan.
-- ============================================================================
CREATE SEQUENCE IF NOT EXISTS sscc_serial_seq START WITH 1 MINVALUE 1 NO CYCLE;

INSERT INTO app_settings (key, value) VALUES ('gs1_company_prefix', NULL) ON CONFLICT (key) DO NOTHING;
INSERT INTO app_settings (key, value) VALUES ('sscc_extension_digit', '0') ON CONFLICT (key) DO NOTHING;

-- A label number belongs to one carton only.
CREATE UNIQUE INDEX IF NOT EXISTS uq_amazon_cartons_sscc ON amazon_cartons (sscc) WHERE sscc IS NOT NULL;
