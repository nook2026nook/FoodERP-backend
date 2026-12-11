-- ============================================================================
-- FoodTrace ERP - 013: Amazon shipments (cartons, lot and expiry)
-- A shipment groups POs going to one Amazon FC. Cartons hold PO items drawn from
-- production batches (lot = batch_number). Marking it ready creates one normal
-- ERP shipment (source 'Amazon') so stock is deducted and recall sees it.
-- ============================================================================

-- 1. Expiry: production_date + shelf life (recipe, else the app setting).
ALTER TABLE recipes ADD COLUMN IF NOT EXISTS shelf_life_days INTEGER;
ALTER TABLE recipes DROP CONSTRAINT IF EXISTS recipes_shelf_life_days_check;
ALTER TABLE recipes ADD CONSTRAINT recipes_shelf_life_days_check CHECK (shelf_life_days IS NULL OR shelf_life_days > 0);
INSERT INTO app_settings (key, value) VALUES ('amazon_default_shelf_life_days', NULL) ON CONFLICT (key) DO NOTHING;

-- 2. ERP shipments may come from Amazon.
ALTER TABLE shipments DROP CONSTRAINT IF EXISTS shipments_source_check;
ALTER TABLE shipments ADD CONSTRAINT shipments_source_check CHECK (source IN ('Manual','QuickBooks API','Amazon'));

-- 3. Shipments, their POs, cartons and carton contents.
CREATE TABLE IF NOT EXISTS amazon_shipments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    status VARCHAR(20) NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft','ready','asn_submitted','asn_accepted','asn_rejected','cancelled')),
    arn VARCHAR(50),                                  -- Amazon Reference Number, typed in for now
    ship_from TEXT,
    ship_to_party_id VARCHAR(20) NOT NULL,            -- FC code; every PO in the shipment goes there
    requested_pickup_date DATE,
    carrier VARCHAR(100),
    mode VARCHAR(3) NOT NULL DEFAULT 'SP' CHECK (mode IN ('SP','LTL')),
    total_weight_kg NUMERIC(10,3) CHECK (total_weight_kg IS NULL OR total_weight_kg >= 0),
    total_volume NUMERIC(10,4) CHECK (total_volume IS NULL OR total_volume >= 0),  -- cubic metres
    shipment_id UUID REFERENCES shipments(id) ON DELETE SET NULL,  -- ERP stock shipment while ready
    asn_transaction_id VARCHAR(100),
    asn_status_message TEXT,
    notes TEXT,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_amazon_shipments_status ON amazon_shipments (status);

CREATE TABLE IF NOT EXISTS amazon_shipment_pos (
    amazon_shipment_id UUID NOT NULL REFERENCES amazon_shipments(id) ON DELETE CASCADE,
    po_id UUID NOT NULL REFERENCES amazon_purchase_orders(id) ON DELETE RESTRICT,
    PRIMARY KEY (amazon_shipment_id, po_id)
);
CREATE INDEX IF NOT EXISTS idx_amazon_shipment_pos_po ON amazon_shipment_pos (po_id);

CREATE TABLE IF NOT EXISTS amazon_cartons (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    amazon_shipment_id UUID NOT NULL REFERENCES amazon_shipments(id) ON DELETE CASCADE,
    carton_number INTEGER NOT NULL CHECK (carton_number > 0),
    sscc VARCHAR(18),
    weight_kg NUMERIC(10,3) CHECK (weight_kg IS NULL OR weight_kg >= 0),
    length_cm NUMERIC(8,2) CHECK (length_cm IS NULL OR length_cm > 0),
    width_cm NUMERIC(8,2) CHECK (width_cm IS NULL OR width_cm > 0),
    height_cm NUMERIC(8,2) CHECK (height_cm IS NULL OR height_cm > 0),
    UNIQUE (amazon_shipment_id, carton_number)
);

CREATE TABLE IF NOT EXISTS amazon_carton_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    carton_id UUID NOT NULL REFERENCES amazon_cartons(id) ON DELETE CASCADE,
    po_item_id UUID NOT NULL REFERENCES amazon_po_items(id) ON DELETE RESTRICT,
    batch_id UUID NOT NULL REFERENCES production_batches(id) ON DELETE RESTRICT,
    quantity INTEGER NOT NULL CHECK (quantity > 0),   -- in the PO item's ordered unit
    lot_number VARCHAR(100) NOT NULL,                 -- batch_number when saved
    expiry_date DATE,                                 -- NULL until shelf life is set or typed in
    expiry_source VARCHAR(10) CHECK (expiry_source IN ('shelf_life','manual')),
    CHECK ((expiry_date IS NULL) = (expiry_source IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_amazon_carton_items_carton ON amazon_carton_items (carton_id);
CREATE INDEX IF NOT EXISTS idx_amazon_carton_items_po_item ON amazon_carton_items (po_item_id);
CREATE INDEX IF NOT EXISTS idx_amazon_carton_items_batch ON amazon_carton_items (batch_id);
