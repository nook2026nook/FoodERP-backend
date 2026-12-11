const express = require('express');
const { z } = require('zod');
const { authenticate, requireAdmin, requireMenuAccess, requireEdit } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const amazonClient = require('../utils/amazonClient');
const { syncPurchaseOrders } = require('../utils/amazonSync');

const router = express.Router();
router.use(authenticate, requireMenuAccess('shipping'));

function handleError(e, res, next) {
  if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
  if (e.status) return res.status(e.status).json({ error: e.message });
  if (e.code === '23503') return res.status(400).json({ error: 'Recipe not found' });
  return next(e);
}

const syncSchema = z.object({ changed_after: z.string().datetime({ offset: true }).optional() });
const listSchema = z.object({
  state: z.enum(['New', 'Acknowledged', 'Closed']).optional(),
  q: z.string().trim().max(50).optional()
});
const poNumberSchema = z.string().trim().min(1).max(50);
// Same targets and checks as the QuickBooks item mapping (qbo_item_map).
const itemMapSchema = z.object({
  vendor_sku: z.string().trim().min(1).max(100),
  asin: z.string().trim().max(20).nullable().optional(),
  recipe_id: z.string().uuid(),
  format: z.enum(['575g', '312g']),
  unit_type: z.enum(['box', 'bag']),
  units_per_case: z.number().int().positive().nullable().optional(),
  notes: z.string().max(1000).nullable().optional()
});

// GET /api/amazon/status: keys configured, last sync and PO counts.
router.get('/status', async (req, res, next) => {
  try {
    const { rows: [last] } = await req.db.query(
      "SELECT started_at, finished_at, ok, counts, error FROM amazon_sync_log WHERE kind = 'purchase_orders' ORDER BY started_at DESC LIMIT 1"
    );
    const { rows: [counts] } = await req.db.query(
      `SELECT (SELECT COUNT(*)::int FROM amazon_purchase_orders) AS pos,
              (SELECT COUNT(*)::int FROM amazon_purchase_orders WHERE po_state <> 'Closed') AS open_pos,
              (SELECT COUNT(*)::int FROM amazon_po_items) AS items,
              (SELECT COUNT(*)::int FROM amazon_po_items WHERE recipe_id IS NULL) AS unmapped_items`
    );
    res.json({ configured: amazonClient.isConfigured(), last_sync: last || null, counts });
  } catch (e) { next(e); }
});

// POST /api/amazon/sync { changed_after? }: pull purchase orders from Amazon.
router.post('/sync', requireEdit('shipping'), async (req, res, next) => {
  try {
    if (!amazonClient.isConfigured()) return res.status(400).json({ error: 'Amazon API keys are not set' });
    const d = syncSchema.parse(req.body || {});
    const counts = await syncPurchaseOrders(req.db, { changedAfter: d.changed_after });
    await logAudit(req.db, req.user.id, 'AMAZON_SYNC', 'amazon', null, null,
      { pos: counts.pos, items: counts.items, unmapped: counts.unmapped_skus.length }, req.ip);
    res.json(counts);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/amazon/purchase-orders?state=&q=: soonest cancel deadline / ship window first.
router.get('/purchase-orders', async (req, res, next) => {
  try {
    const d = listSchema.parse(req.query);
    const search = d.q ? `%${d.q.replace(/[\\%_]/g, '\\$&')}%` : null;
    const { rows } = await req.db.query(
      `SELECT po.id, po.po_number, po.po_state, po.po_date, po.ship_window_start, po.ship_window_end,
              po.cancel_deadline, po.ship_to_party_id, po.selling_party_id, po.freight_terms, po.payment_terms,
              po.last_changed_at, po.synced_at,
              COUNT(i.id)::int AS item_count,
              COUNT(i.id) FILTER (WHERE i.recipe_id IS NULL)::int AS unmapped_count,
              COUNT(i.id) FILTER (WHERE i.recipe_id IS NULL) = 0 AS all_mapped
         FROM amazon_purchase_orders po
         LEFT JOIN amazon_po_items i ON i.po_id = po.id
        WHERE ($1::text IS NULL OR po.po_state = $1)
          AND ($2::text IS NULL OR po.po_number ILIKE $2)
        GROUP BY po.id
        ORDER BY po.cancel_deadline ASC NULLS LAST, po.ship_window_start ASC NULLS LAST, po.po_number
        LIMIT 500`,
      [d.state || null, search]
    );
    res.json(rows);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/amazon/purchase-orders/:poNumber: the PO with its items and mapped product.
router.get('/purchase-orders/:poNumber', async (req, res, next) => {
  try {
    const poNumber = poNumberSchema.parse(req.params.poNumber);
    const { rows: [po] } = await req.db.query(
      `SELECT id, po_number, po_state, po_date, ship_window_start, ship_window_end, cancel_deadline,
              ship_to_party_id, selling_party_id, freight_terms, payment_terms, last_changed_at, synced_at
         FROM amazon_purchase_orders WHERE po_number = $1`, [poNumber]
    );
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const { rows: items } = await req.db.query(
      `SELECT i.id, i.item_seq, i.asin, i.vendor_sku, i.external_id, i.ordered_qty, i.ordered_unit,
              i.ordered_unit_size, i.accepted_qty, i.net_cost, i.currency,
              i.recipe_id, r.name AS recipe_name, i.format, i.unit_type
         FROM amazon_po_items i LEFT JOIN recipes r ON r.id = i.recipe_id
        WHERE i.po_id = $1
        ORDER BY i.item_seq`, [po.id]
    );
    res.json({ ...po, items });
  } catch (e) { handleError(e, res, next); }
});

// GET /api/amazon/item-map (admin): Amazon vendor SKU -> recipe + format + bag/box.
router.get('/item-map', requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await req.db.query(
      `SELECT m.*, r.name AS recipe_name FROM amazon_item_map m JOIN recipes r ON r.id = m.recipe_id
        ORDER BY m.vendor_sku`
    );
    res.json(rows);
  } catch (e) { next(e); }
});

// PUT /api/amazon/item-map (admin): upsert one mapping; PO items already synced with that SKU are mapped too.
router.put('/item-map', requireAdmin, async (req, res, next) => {
  try {
    const d = itemMapSchema.parse(req.body);
    const { rows: [before] } = await req.db.query('SELECT * FROM amazon_item_map WHERE vendor_sku = $1', [d.vendor_sku]);
    const { rows: [mapping] } = await req.db.query(
      `INSERT INTO amazon_item_map (vendor_sku, asin, recipe_id, format, unit_type, units_per_case, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (vendor_sku) DO UPDATE SET asin = EXCLUDED.asin, recipe_id = EXCLUDED.recipe_id,
         format = EXCLUDED.format, unit_type = EXCLUDED.unit_type, units_per_case = EXCLUDED.units_per_case,
         notes = EXCLUDED.notes, updated_at = NOW()
       RETURNING *`,
      [d.vendor_sku, d.asin ?? null, d.recipe_id, d.format, d.unit_type, d.units_per_case ?? null, d.notes ?? null]
    );
    const { rowCount: applied } = await req.db.query(
      'UPDATE amazon_po_items SET recipe_id = $2, format = $3, unit_type = $4 WHERE vendor_sku = $1',
      [d.vendor_sku, d.recipe_id, d.format, d.unit_type]
    );
    await logAudit(req.db, req.user.id, 'UPSERT', 'amazon_item_map', d.vendor_sku, before || null, mapping, req.ip);
    res.json({ mapping, applied });
  } catch (e) { handleError(e, res, next); }
});

module.exports = router;
