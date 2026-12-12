-- ============================================================================
-- FoodTrace ERP - 016: Best before date (BBD) on production batches
-- Client rule (utils/bestBefore.js): the 27th of the production month, one year later,
-- the same for every product. Production in December 2026 -> 2027-12-27.
-- best_before_manual: the user typed the date; it then no longer follows the production date.
-- ============================================================================
ALTER TABLE production_batches ADD COLUMN IF NOT EXISTS best_before_date DATE;
ALTER TABLE production_batches ADD COLUMN IF NOT EXISTS best_before_manual BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE production_batches
   SET best_before_date = make_date(EXTRACT(YEAR FROM production_date)::int + 1, EXTRACT(MONTH FROM production_date)::int, 27)
 WHERE best_before_date IS NULL AND NOT best_before_manual;

-- Finished stock carries the BBD (same definition as 002, best_before_date appended at the end).
CREATE OR REPLACE VIEW batch_finished_stock AS
WITH packed AS (
    SELECT b.id AS batch_id, b.recipe_id, b.batch_number, b.production_date, b.status,
           f.format, f.boxes, f.bags, b.best_before_date
      FROM production_batches b
      JOIN batch_packaging p ON p.batch_id = b.id
     CROSS JOIN LATERAL (VALUES ('575g'::varchar, p.boxes_575g, p.bags_575g),
                                ('312g'::varchar, p.boxes_312g, p.bags_312g)) AS f(format, boxes, bags)
     WHERE b.status <> 'Cancelled'
),
shipped AS (
    SELECT a.batch_id, l.format,
           SUM(a.boxes)::int AS boxes, SUM(a.bags)::int AS bags
      FROM shipment_allocations a
      JOIN shipment_lines l ON l.id = a.line_id
     GROUP BY a.batch_id, l.format
),
adjusted AS (
    SELECT batch_id, format,
           SUM(box_delta)::int AS boxes, SUM(bag_delta)::int AS bags
      FROM inventory_adjustments
     WHERE batch_id IS NOT NULL
     GROUP BY batch_id, format
)
SELECT p.batch_id, p.recipe_id, p.batch_number, p.production_date, p.status, p.format,
       p.boxes AS packed_boxes,
       p.bags AS packed_bags,
       COALESCE(s.boxes, 0) AS shipped_boxes,
       COALESCE(s.bags, 0) AS shipped_bags,
       p.boxes + COALESCE(a.boxes, 0) - COALESCE(s.boxes, 0) AS boxes_on_hand,
       p.bags + COALESCE(a.bags, 0) - COALESCE(s.bags, 0) AS bags_on_hand,
       p.best_before_date
  FROM packed p
  LEFT JOIN shipped s ON s.batch_id = p.batch_id AND s.format = p.format
  LEFT JOIN adjusted a ON a.batch_id = p.batch_id AND a.format = p.format;
