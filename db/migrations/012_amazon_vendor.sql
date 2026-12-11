-- ============================================================================
-- FoodTrace ERP - 012: Amazon Vendor Central (1P) purchase orders (2026-12-11),
-- pulled from SP-API Retail Procurement Orders v1 (getPurchaseOrders).
-- Amazon SKUs map to recipe + format + bag/box, like QuickBooks items
-- (qbo_item_map, DECISIONS.md #36). POs reserve no stock and link to no lot or
-- batch yet, so recall queries are unaffected.
-- ============================================================================

-- Amazon vendor SKU (vendorProductIdentifier, e.g. AMZB02) -> finished product.
CREATE TABLE IF NOT EXISTS amazon_item_map (
    vendor_sku VARCHAR(100) PRIMARY KEY,
    asin VARCHAR(20),
    recipe_id UUID NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
    format VARCHAR(10) NOT NULL CHECK (format IN ('575g','312g')),
    unit_type VARCHAR(10) NOT NULL CHECK (unit_type IN ('box','bag')),
    units_per_case INTEGER CHECK (units_per_case > 0),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_amazon_item_map_recipe ON amazon_item_map (recipe_id);

CREATE TABLE IF NOT EXISTS amazon_purchase_orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    po_number VARCHAR(50) UNIQUE NOT NULL,            -- purchaseOrderNumber
    po_state VARCHAR(20) NOT NULL,                    -- New | Acknowledged | Closed
    po_date TIMESTAMPTZ,                              -- purchaseOrderDate
    ship_window_start TIMESTAMPTZ,                    -- shipWindow "start--end"
    ship_window_end TIMESTAMPTZ,
    -- Not in the SP-API order: shown in Vendor Central only. Kept for manual entry; sync never overwrites it.
    cancel_deadline TIMESTAMPTZ,
    ship_to_party_id VARCHAR(50),                     -- shipToParty.partyId, e.g. YYZ4
    selling_party_id VARCHAR(50),                     -- sellingParty.partyId = vendor code, e.g. 9ZMS5
    freight_terms VARCHAR(50),                        -- importDetails.methodOfPayment (import POs only)
    payment_terms VARCHAR(50),                        -- paymentMethod (Invoice | Consignment | CreditCard | Prepaid)
    raw JSONB NOT NULL,                               -- the order as Amazon sent it
    last_changed_at TIMESTAMPTZ,                      -- purchaseOrderChangedDate, else purchaseOrderStateChangedDate
    synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_amazon_po_state ON amazon_purchase_orders (po_state);
CREATE INDEX IF NOT EXISTS idx_amazon_po_schedule ON amazon_purchase_orders (cancel_deadline, ship_window_start);

CREATE TABLE IF NOT EXISTS amazon_po_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    po_id UUID NOT NULL REFERENCES amazon_purchase_orders(id) ON DELETE CASCADE,
    item_seq VARCHAR(20) NOT NULL,                    -- itemSequenceNumber
    asin VARCHAR(20),                                 -- amazonProductIdentifier
    vendor_sku VARCHAR(100),                          -- vendorProductIdentifier (model number, e.g. AMZB02)
    external_id VARCHAR(50),                          -- UPC: not in the SP-API order item; filled later if needed
    ordered_qty INTEGER,                              -- orderedQuantity.amount, as sent (not converted)
    ordered_unit VARCHAR(10),                         -- orderedQuantity.unitOfMeasure: Cases | Eaches
    ordered_unit_size INTEGER,                        -- orderedQuantity.unitSize: units per case
    accepted_qty INTEGER,                             -- from acknowledgements (later step); NULL until then
    net_cost NUMERIC(12,4),                           -- netCost.amount (a decimal string in the API)
    currency VARCHAR(3),                              -- netCost.currencyCode
    recipe_id UUID REFERENCES recipes(id) ON DELETE SET NULL,  -- from amazon_item_map during sync
    format VARCHAR(10) CHECK (format IN ('575g','312g')),
    unit_type VARCHAR(10) CHECK (unit_type IN ('box','bag')),
    raw JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (po_id, item_seq)
);
CREATE INDEX IF NOT EXISTS idx_amazon_po_items_sku ON amazon_po_items (vendor_sku);

CREATE TABLE IF NOT EXISTS amazon_sync_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind VARCHAR(30) NOT NULL,                        -- e.g. purchase_orders
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    ok BOOLEAN,                                       -- NULL while running
    counts JSONB,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_amazon_sync_log_kind ON amazon_sync_log (kind, started_at DESC);
