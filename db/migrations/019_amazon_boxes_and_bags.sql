-- ============================================================================
-- FoodTrace ERP - 019: Amazon cartons from boxes AND single bags
-- Client rule: 1 Amazon unit = 1 bag. A full carton of 12 = 1 box from stock; a partial
-- carton is filled from single bags, never by opening a box.
-- Each carton line records what it takes from stock: stock_unit 'box' | 'bag', stock_qty.
-- amazon_item_map.unit_type is no longer used (kept, now optional, for old rows and exports).
-- ============================================================================
ALTER TABLE amazon_item_map ALTER COLUMN unit_type DROP NOT NULL;

ALTER TABLE amazon_carton_items ADD COLUMN IF NOT EXISTS stock_unit VARCHAR(3);
ALTER TABLE amazon_carton_items ADD COLUMN IF NOT EXISTS stock_qty INTEGER;

-- Lines of ready (or later) shipments: what their ERP allocations already took under the old
-- rule (one ordered unit x case size = one unit of the mapped unit_type), so nothing moves.
UPDATE amazon_carton_items ci
   SET stock_unit = COALESCE(i.unit_type, 'bag'),
       stock_qty = ci.quantity * CASE WHEN i.ordered_unit = 'Cases' THEN COALESCE(i.ordered_unit_size, 1) ELSE 1 END
  FROM amazon_po_items i, amazon_cartons c, amazon_shipments s
 WHERE i.id = ci.po_item_id AND c.id = ci.carton_id AND s.id = c.amazon_shipment_id
   AND s.status <> 'draft' AND ci.stock_unit IS NULL;

-- Draft lines (no stock moved yet): the new rule. Bags = quantity x case size; whole 12-bag
-- boxes when the SKU packs 12 per case, otherwise single bags.
UPDATE amazon_carton_items ci
   SET stock_unit = CASE WHEN x.box THEN 'box' ELSE 'bag' END,
       stock_qty = CASE WHEN x.box THEN x.bags / 12 ELSE x.bags END
  FROM (SELECT d.id, d.bags, (d.per_case = 12 AND d.bags % 12 = 0) AS box
          FROM (SELECT ci2.id, COALESCE(m.units_per_case, 12) AS per_case,
                       ci2.quantity * CASE WHEN i.ordered_unit = 'Cases' THEN COALESCE(i.ordered_unit_size, 1) ELSE 1 END AS bags
                  FROM amazon_carton_items ci2
                  JOIN amazon_po_items i ON i.id = ci2.po_item_id
                  LEFT JOIN amazon_item_map m ON m.vendor_sku = i.vendor_sku
                 WHERE ci2.stock_unit IS NULL) d) x
 WHERE x.id = ci.id;

ALTER TABLE amazon_carton_items ALTER COLUMN stock_unit SET NOT NULL;
ALTER TABLE amazon_carton_items ALTER COLUMN stock_qty SET NOT NULL;
ALTER TABLE amazon_carton_items DROP CONSTRAINT IF EXISTS amazon_carton_items_stock_unit_check;
ALTER TABLE amazon_carton_items ADD CONSTRAINT amazon_carton_items_stock_unit_check
    CHECK (stock_unit IN ('box', 'bag') AND stock_qty > 0);

-- Transit days to each FC (estimated delivery = ship date + days): defaults, only if none are set.
INSERT INTO amazon_fc_transit_days (fc_code, days)
SELECT v.fc_code, v.days
  FROM (VALUES ('YHM1', 3), ('YOW3', 3), ('YYZ4', 3), ('YYZ7', 3), ('YXU1', 3), ('XYY4', 3),
               ('YVR2', 10), ('YYC4', 10), ('YEG2', 10)) AS v(fc_code, days)
 WHERE NOT EXISTS (SELECT 1 FROM amazon_fc_transit_days);
