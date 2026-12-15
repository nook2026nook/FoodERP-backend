const express = require('express');
const { z } = require('zod');
const { authenticate, requireAdmin, requireMenuAccess, requireEdit } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const amazonClient = require('../utils/amazonClient');
const { syncPurchaseOrders } = require('../utils/amazonSync');
const shipments = require('../utils/amazonShipments');
const { labelsHtml } = require('../utils/amazonLabels');
const asn = require('../utils/amazonAsn');
const { importShipmentDetails } = require('../utils/amazonVcImport');
const { importPoItems } = require('../utils/amazonPoImport');
const asnSheet = require('../utils/amazonAsnSheet');
const { httpError } = require('../utils/stock');
const { withTransaction } = require('../db');
const { gs1CheckDigit } = require('../utils/sscc');

const router = express.Router();
router.use(authenticate, requireMenuAccess('shipping'));

function handleError(e, res, next) {
  if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
  if (e.status) return res.status(e.status).json({ error: e.message, ...(e.details ? { details: e.details } : {}) });
  if (e.code === '23503') return res.status(400).json({ error: 'Recipe not found' });
  if (e.constraint === 'uq_amazon_cartons_amazon_carton_id') return res.status(409).json({ error: 'That Amazon carton ID is already on another carton' });
  return next(e);
}

// Suggestion only, from the model number: AMZA = 575g, AMZB = 312g, AMZGFD (gluten free) = none. Bags only.
function suggestMapping(sku) {
  const s = String(sku || '').toUpperCase();
  const format = s.startsWith('AMZGFD') ? null : s.startsWith('AMZA') ? '575g' : s.startsWith('AMZB') ? '312g' : null;
  return { suggested_format: format, suggested_unit_type: 'bag' };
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
  // No longer used for stock (full cartons take boxes, partial cartons single bags); kept for old clients.
  unit_type: z.enum(['box', 'bag']).nullable().optional(),
  // UPC-A: 12 digits, the last one the GS1 check digit.
  upc: z.string().trim().regex(/^\d{12}$/, 'A UPC is 12 digits')
    .refine((u) => gs1CheckDigit(u.slice(0, 11)) === Number(u[11]), 'The UPC check digit is wrong').nullable().optional(),
  units_per_case: z.number().int().positive().max(1000).nullish().transform((v) => v ?? 12),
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
    const { amazon_connection_mode: mode } = await shipments.getSettings(req.db);
    res.json({ configured: amazonClient.isConfigured(), connection_mode: mode, last_sync: last || null, counts });
  } catch (e) { next(e); }
});

// POST /api/amazon/import/shipment-details?dryRun=true { csv }: file mode. The Vendor Central
// Shipments export: attaches ARNs to drafts, updates known ARNs, creates drafts for known POs.
// Never touches cartons, stock or status. dryRun runs everything, then rolls back.
const importSchema = z.object({ csv: z.string().min(1, 'The file is empty').max(2 * 1024 * 1024, 'The file is over 2 MB') });
class DryRunDone { constructor(result) { this.result = result; } }
router.post('/import/shipment-details', requireEdit('shipping'), async (req, res, next) => {
  try {
    const { csv } = importSchema.parse(req.body || {});
    const dryRun = req.query.dryRun === 'true' || req.query.dryRun === '1';
    let result;
    try {
      result = await withTransaction(async (client) => {
        const r = await importShipmentDetails(client, csv, { userId: req.user.id, ip: req.ip });
        if (dryRun) throw new DryRunDone(r);
        return r;
      });
    } catch (e) {
      if (!(e instanceof DryRunDone)) throw e;
      result = e.result;
    }
    if (dryRun) result.created.forEach((c) => { c.shipment_id = null; }); // rolled back: no real id
    res.json({ dry_run: dryRun, ...result });
  } catch (e) { handleError(e, res, next); }
});

// POST /api/amazon/import/po-items?dryRun=true { csv }: file mode. The Vendor Central "Export PO items to CSV"
// file creates / updates POs and their items (no API needed). A real run is logged in amazon_sync_log.
router.post('/import/po-items', requireEdit('shipping'), async (req, res, next) => {
  try {
    const { csv } = importSchema.parse(req.body || {});
    const dryRun = req.query.dryRun === 'true' || req.query.dryRun === '1';
    const run = (client) => importPoItems(client, csv, { userId: req.user.id, ip: req.ip, dryRun });
    if (dryRun) {
      let result;
      try {
        await withTransaction(async (client) => { throw new DryRunDone(await run(client)); });
      } catch (e) {
        if (!(e instanceof DryRunDone)) throw e;
        result = e.result;
      }
      return res.json(result);
    }
    const { rows: [log] } = await req.db.query("INSERT INTO amazon_sync_log (kind) VALUES ('po_file_import') RETURNING id");
    try {
      const result = await withTransaction(run);
      await req.db.query('UPDATE amazon_sync_log SET finished_at = NOW(), ok = true, counts = $2 WHERE id = $1',
        [log.id, { ...result.totals, created: result.created.length, updated: result.updated.length, skipped: result.skipped.length, unmapped_skus: result.unmapped_skus.map((u) => u.vendor_sku) }]);
      res.json(result);
    } catch (e) {
      await req.db.query('UPDATE amazon_sync_log SET finished_at = NOW(), ok = false, error = $2 WHERE id = $1', [log.id, e.message]);
      throw e;
    }
  } catch (e) { handleError(e, res, next); }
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
              po.last_changed_at, po.synced_at, po.vc_status, po.source, po.vc_imported_at,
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
              ship_to_party_id, selling_party_id, freight_terms, payment_terms, last_changed_at, synced_at,
              vc_status, source, vc_imported_at
         FROM amazon_purchase_orders WHERE po_number = $1`, [poNumber]
    );
    if (!po) return res.status(404).json({ error: 'Purchase order not found' });
    const { rows: items } = await req.db.query(
      `SELECT i.id, i.item_seq, i.asin, i.vendor_sku, i.external_id, i.ordered_qty, i.ordered_unit,
              i.ordered_unit_size, i.accepted_qty, i.net_cost, i.currency,
              i.product_name, i.external_id_type, i.availability, i.asn_qty, i.received_qty, i.cancelled_qty, i.remaining_qty, i.expected_date,
              i.recipe_id, r.name AS recipe_name, i.format, i.unit_type, m.upc, m.units_per_case
         FROM amazon_po_items i LEFT JOIN recipes r ON r.id = i.recipe_id
         LEFT JOIN amazon_item_map m ON m.vendor_sku = i.vendor_sku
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
    // ?unmapped=true: also the SKUs seen on PO items that have no mapping, with a suggestion only (never saved).
    if (req.query.unmapped !== 'true') return res.json(rows);
    const { rows: seen } = await req.db.query(
      `SELECT DISTINCT ON (i.vendor_sku) i.vendor_sku, i.asin, i.product_name, i.external_id
         FROM amazon_po_items i
        WHERE i.vendor_sku IS NOT NULL AND i.recipe_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM amazon_item_map m WHERE m.vendor_sku = i.vendor_sku)
        ORDER BY i.vendor_sku, i.created_at DESC`
    );
    res.json({ mappings: rows, unmapped: seen.map((u) => ({ ...u, ...suggestMapping(u.vendor_sku) })) });
  } catch (e) { next(e); }
});

// PUT /api/amazon/item-map (admin): upsert one mapping; PO items already synced with that SKU are mapped too.
router.put('/item-map', requireAdmin, async (req, res, next) => {
  try {
    const d = itemMapSchema.parse(req.body);
    const { rows: [before] } = await req.db.query('SELECT * FROM amazon_item_map WHERE vendor_sku = $1', [d.vendor_sku]);
    const { rows: [mapping] } = await req.db.query(
      `INSERT INTO amazon_item_map (vendor_sku, asin, recipe_id, format, unit_type, units_per_case, upc, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (vendor_sku) DO UPDATE SET asin = EXCLUDED.asin, recipe_id = EXCLUDED.recipe_id,
         format = EXCLUDED.format, unit_type = EXCLUDED.unit_type, units_per_case = EXCLUDED.units_per_case,
         upc = EXCLUDED.upc, notes = EXCLUDED.notes, updated_at = NOW()
       RETURNING *`,
      [d.vendor_sku, d.asin ?? null, d.recipe_id, d.format, d.unit_type ?? null, d.units_per_case, d.upc ?? null, d.notes ?? null]
    );
    const { rowCount: applied } = await req.db.query(
      'UPDATE amazon_po_items SET recipe_id = $2, format = $3, unit_type = $4 WHERE vendor_sku = $1',
      [d.vendor_sku, d.recipe_id, d.format, d.unit_type ?? null]
    );
    await logAudit(req.db, req.user.id, 'UPSERT', 'amazon_item_map', d.vendor_sku, before || null, mapping, req.ip);
    res.json({ mapping, applied });
  } catch (e) { handleError(e, res, next); }
});

// ---------------------------------------------------------------------------
// Shipments: cartons, lot and expiry (rules in utils/amazonShipments.js)
// ---------------------------------------------------------------------------
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const uuid = z.string().uuid();
const createShipmentSchema = z.object({ po_numbers: z.array(poNumberSchema).min(1).max(50) });
// Only these columns can be written by PUT /shipments/:id (zod drops any other key).
const headerSchema = z.object({
  arn: z.string().trim().max(50).nullable().optional(),
  ship_from: z.string().trim().max(1000).nullable().optional(),
  requested_pickup_date: day.nullable().optional(),
  estimated_delivery_date: day.nullable().optional(),
  carrier: z.string().trim().max(100).nullable().optional(),
  // Standard Carrier Alpha Code, 2-4 letters; UPS = UPSN.
  carrier_scac: z.string().trim().toUpperCase().regex(/^[A-Z]{2,4}$/, 'A SCAC is 2 to 4 letters').optional(),
  mode: z.enum(['SP', 'LTL']).optional(),
  total_weight_kg: z.number().nonnegative().nullable().optional(),
  total_volume: z.number().nonnegative().nullable().optional(),
  // Shipment reference ID / BOL: the QuickBooks invoice number (e.g. 1529).
  invoice_number: z.string().trim().max(100).nullable().optional(),
  estimated_weight_lbs: z.number().nonnegative().max(99999999).nullable().optional(),
  notes: z.string().max(2000).nullable().optional()
});
const size = z.number().positive().nullable().optional();
// Carrier tracking number (UPS: 1Z + 16 letters/digits); spaces dropped, upper case.
const trackingNumber = z.string().transform((v) => v.replace(/\s+/g, '').toUpperCase())
  .pipe(z.string().regex(/^[A-Z0-9]{6,40}$/, 'A tracking number is 6 to 40 letters and digits')).nullable().optional();
// Amazon's own carton code (containerIdentificationType AMZNCC), printed under its Code 128 barcode.
const amazonCartonId = z.string().transform((v) => v.trim().toUpperCase())
  .pipe(z.string().regex(/^AMZNCC[A-Z0-9]{1,44}$/, 'An Amazon carton ID starts with AMZNCC, then letters and digits')).nullable().optional();
const cartonsSchema = z.object({
  cartons: z.array(z.object({
    carton_number: z.number().int().positive(),
    tracking_number: trackingNumber,
    amazon_carton_id: amazonCartonId,
    weight_kg: z.number().nonnegative().nullable().optional(),
    length_cm: size, width_cm: size, height_cm: size,
    items: z.array(z.object({
      po_item_id: uuid,
      batch_id: uuid,
      quantity: z.number().int().positive(),            // in the PO item's ordered unit (1 unit = 1 bag)
      // What it takes from stock; left out = whole boxes for a full 12-bag carton, else single bags.
      stock_unit: z.enum(['box', 'bag']).optional(),
      stock_qty: z.number().int().positive().optional(),
      expiry_date: day.nullable().optional()            // typed in: overrides the batch's best before date
    })).max(200)
  })).max(500)
});
const settingsSchema = z.object({
  ship_from: z.string().trim().max(1000).nullable().optional(),
  // GS1 company prefix: 7-10 digits; with the extension digit and serial it makes the 18-digit SSCC.
  gs1_company_prefix: z.string().trim().regex(/^\d{7,10}$/, 'The GS1 company prefix is 7 to 10 digits').nullable().optional(),
  sscc_extension_digit: z.number().int().min(0).max(9).optional(),
  // Amazon party IDs (e.g. vendor code 9ZMS5, warehouse IDs): letters and digits.
  amazon_ship_from_party_id: z.string().trim().regex(/^[A-Za-z0-9]{1,50}$/, 'Party IDs are letters and digits').nullable().optional(),
  amazon_selling_party_id: z.string().trim().regex(/^[A-Za-z0-9]{1,50}$/, 'Party IDs are letters and digits').nullable().optional(),
  amazon_carton_id_type: z.enum(shipments.CARTON_ID_TYPES).optional(),
  // 'file': work from Vendor Central exports; 'api': from the SP-API.
  amazon_connection_mode: z.enum(shipments.CONNECTION_MODES).optional(),
  // Replaces the whole list: transit days from us to each FC (estimated delivery = ship date + days).
  fc_transit_days: z.array(z.object({
    fc_code: z.string().trim().toUpperCase().regex(/^[A-Z0-9]{2,20}$/, 'FC codes are letters and digits'),
    days: z.number().int().min(0).max(60)
  })).max(500).refine((l) => new Set(l.map((t) => t.fc_code)).size === l.length, 'Each FC once').optional()
});
const trackingSchema = z.array(z.object({
  carton_number: z.number().int().positive(),
  tracking_number: trackingNumber,
  amazon_carton_id: amazonCartonId
})).min(1).max(500);

// GET /api/amazon/shipments?status=
router.get('/shipments', async (req, res, next) => {
  try {
    const { status } = z.object({
      status: z.enum(['draft', 'ready', 'asn_submitted', 'asn_accepted', 'asn_rejected', 'cancelled']).optional()
    }).parse(req.query);
    const { rows } = await req.db.query(
      `SELECT s.id, s.status, s.arn, s.ship_to_party_id, s.requested_pickup_date, s.carrier, s.mode,
              s.vc_status, s.scheduled_pickup_date, s.total_cartons_vc, s.estimated_weight_lbs, s.total_volume_cuft, s.vc_imported_at,
              s.shipment_id, s.created_at, s.updated_at,
              ARRAY(SELECT p.po_number FROM amazon_shipment_pos sp JOIN amazon_purchase_orders p ON p.id = sp.po_id
                     WHERE sp.amazon_shipment_id = s.id ORDER BY p.po_number) AS po_numbers,
              (SELECT COUNT(*)::int FROM amazon_cartons c WHERE c.amazon_shipment_id = s.id) AS cartons,
              (SELECT COALESCE(SUM(ci.quantity), 0)::int FROM amazon_carton_items ci
                 JOIN amazon_cartons c ON c.id = ci.carton_id WHERE c.amazon_shipment_id = s.id) AS quantity
         FROM amazon_shipments s
        WHERE ($1::text IS NULL OR s.status = $1)
        ORDER BY s.created_at DESC LIMIT 500`, [status || null]
    );
    res.json(rows);
  } catch (e) { handleError(e, res, next); }
});

// POST /api/amazon/shipments { po_numbers[] }: new draft; every PO must go to the same FC.
router.post('/shipments', requireEdit('shipping'), async (req, res, next) => {
  try {
    const d = createShipmentSchema.parse(req.body);
    const shipment = await withTransaction(async (client) => {
      const id = await shipments.createShipment(client, d.po_numbers, req.user.id);
      const saved = await shipments.getShipment(client, id);
      await logAudit(client, req.user.id, 'CREATE', 'amazon_shipment', id, null, { po_numbers: d.po_numbers, ship_to: saved.ship_to_party_id }, req.ip);
      return saved;
    });
    res.status(201).json(shipment);
  } catch (e) { handleError(e, res, next); }
});

router.get('/shipments/:id', async (req, res, next) => {
  try {
    res.json(await shipments.getShipment(req.db, uuid.parse(req.params.id)));
  } catch (e) { handleError(e, res, next); }
});

// PUT /api/amazon/shipments/:id: header fields (draft or ready).
router.put('/shipments/:id', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const d = headerSchema.parse(req.body || {});
    const saved = await withTransaction(async (client) => {
      const before = await shipments.getShipment(client, id);
      await shipments.updateHeader(client, id, d);
      await logAudit(client, req.user.id, 'UPDATE', 'amazon_shipment', id,
        Object.fromEntries(Object.keys(d).map((k) => [k, before[k]])), d, req.ip);
      return shipments.getShipment(client, id);
    });
    res.json(saved);
  } catch (e) { handleError(e, res, next); }
});

// PUT /api/amazon/shipments/:id/cartons { cartons[] }: replace the whole carton plan of a draft; in ready, weights and dimensions only.
router.put('/shipments/:id/cartons', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const d = cartonsSchema.parse(req.body || {});
    const saved = await withTransaction(async (client) => {
      const before = await shipments.getShipment(client, id);
      await shipments.saveCartons(client, id, d.cartons);
      const after = await shipments.getShipment(client, id);
      await logAudit(client, req.user.id, 'UPDATE_CARTONS', 'amazon_shipment', id, before.cartons, after.cartons, req.ip);
      return after;
    });
    res.json(saved);
  } catch (e) { handleError(e, res, next); }
});

// POST /api/amazon/shipments/:id/auto-pack: replace a draft's plan with single-SKU cartons from FIFO batches.
router.post('/shipments/:id/auto-pack', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const saved = await withTransaction(async (client) => {
      const before = await shipments.getShipment(client, id);
      const result = await shipments.autoPack(client, id);
      const after = await shipments.getShipment(client, id);
      await logAudit(client, req.user.id, 'AMAZON_AUTO_PACK', 'amazon_shipment', id, before.cartons, { cartons: after.cartons, notes: result.notes }, req.ip);
      return { ...after, auto_pack: result };
    });
    res.json(saved);
  } catch (e) { handleError(e, res, next); }
});

// PUT /api/amazon/shipments/:id/tracking [{ carton_number, tracking_number?, amazon_carton_id? }]: ready or later.
router.put('/shipments/:id/tracking', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const d = trackingSchema.parse(req.body);
    const saved = await withTransaction(async (client) => {
      const before = await shipments.getShipment(client, id);
      await shipments.setCartonCodes(client, id, d);
      const after = await shipments.getShipment(client, id);
      const codes = (s) => s.cartons.map((c) => ({ carton_number: c.carton_number, tracking_number: c.tracking_number, amazon_carton_id: c.amazon_carton_id }));
      await logAudit(client, req.user.id, 'UPDATE_TRACKING', 'amazon_shipment', id, codes(before), codes(after), req.ip);
      return after;
    });
    res.json(saved);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/amazon/shipments/:id/batch-suggestions: per PO item, batches with stock, oldest first.
router.get('/shipments/:id/batch-suggestions', async (req, res, next) => {
  try {
    res.json(await shipments.batchSuggestions(req.db, uuid.parse(req.params.id)));
  } catch (e) { handleError(e, res, next); }
});

// GET /api/amazon/shipments/:id/labels: printable 4x6 in carton labels (HTML), ready or later.
// Bearer auth like every API call: the frontend fetches the HTML and opens it in a new window.
router.get('/shipments/:id/labels', async (req, res, next) => {
  try {
    const html = await labelsHtml(req.db, uuid.parse(req.params.id));
    res.set('Cache-Control', 'no-store').type('html').send(html);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/amazon/shipments/:id/asn-preview: the ASN JSON that would be sent now + what blocks it. No network.
router.get('/shipments/:id/asn-preview', async (req, res, next) => {
  try {
    res.json(await asn.previewAsn(req.db, uuid.parse(req.params.id)));
  } catch (e) { handleError(e, res, next); }
});

// File mode, part 3: Amazon's own ASN spreadsheet (Vendor Central > Submit ASN > Use spreadsheet).
// GET asn-sheet-prep: what to set in Vendor Central BEFORE downloading the template (carton count, tracking IDs).
router.get('/shipments/:id/asn-sheet-prep', async (req, res, next) => {
  try {
    res.json(asnSheet.prep(await shipments.getShipment(req.db, uuid.parse(req.params.id))));
  } catch (e) { handleError(e, res, next); }
});

// POST asn-spreadsheet?dryRun= { xlsx_base64 }: checks the downloaded template against the packed shipment.
// dryRun writes nothing and returns the report. A real run saves the AMZNCC box codes (+ the ASN number if empty)
// in one transaction and returns the filled .xlsx. The global carton ID type setting is never changed.
// (The global JSON limit is 10 MB; the file itself is capped at 2 MB, about 2.8 MB as base64.)
const sheetSchema = z.object({ xlsx_base64: z.string().min(1, 'The file is empty').max(2_800_000, 'The file is over 2 MB') });
const AMZNCC_CODE = /^AMZNCC[A-Z0-9]{1,44}$/;
const SHEET_STATUSES = ['draft', 'ready', 'asn_submitted', 'asn_accepted', 'asn_rejected'];
router.post('/shipments/:id/asn-spreadsheet', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const { xlsx_base64: b64 } = sheetSchema.parse(req.body || {});
    const buffer = Buffer.from(b64.replace(/^data:[^,]*,/, ''), 'base64');
    if (!buffer.length || buffer.length > 2 * 1024 * 1024) throw httpError(400, 'The file is empty or over 2 MB');
    const template = asnSheet.readTemplate(buffer);
    if (req.query.dryRun === 'true' || req.query.dryRun === '1') {
      const s = await shipments.getShipment(req.db, id);
      shipments.requireStatus(s, SHEET_STATUSES, 'fill the ASN spreadsheet');
      const r = asnSheet.check(s, template);
      return res.json({
        dry_run: true, ok: r.errors.length === 0, asn_number: template.asn_number, boxes: template.boxes.length,
        lines: template.rows.length, errors: r.errors, warnings: r.warnings, cartons: r.cartons
      });
    }
    const filled = await withTransaction(async (client) => {
      const locked = await shipments.loadShipment(client, id, { lock: true });
      shipments.requireStatus(locked, SHEET_STATUSES, 'fill the ASN spreadsheet');
      const s = await shipments.getShipment(client, id);
      const out = asnSheet.fill(buffer, s, template); // throws 400 with the list when the check fails
      const before = {}; const after = {};
      const warnings = [];
      s.cartons.forEach((c, i) => {
        const code = template.boxes[i].amzncc.toUpperCase();
        if (!AMZNCC_CODE.test(code)) { warnings.push(`Box ${i + 1}: ${code || '(empty)'} is not an AMZNCC code, not saved`); return; }
        if (c.amazon_carton_id !== code) { before[c.carton_number] = c.amazon_carton_id; after[c.carton_number] = code; }
      });
      const changed = Object.keys(after).map(Number);
      const idOf = new Map(s.cartons.map((c) => [c.carton_number, c.id]));
      if (changed.length) { // free the old codes first so two cartons can swap codes
        await client.query('UPDATE amazon_cartons SET amazon_carton_id = NULL WHERE id = ANY($1)', [changed.map((n) => idOf.get(n))]);
        for (const n of changed) await client.query('UPDATE amazon_cartons SET amazon_carton_id = $2 WHERE id = $1', [idOf.get(n), after[n]]);
      }
      const asnSaved = !s.vc_asn;
      await client.query(
        `UPDATE amazon_shipments SET vc_asn = COALESCE(NULLIF(vc_asn, ''), $2), updated_at = NOW() WHERE id = $1`, [id, template.asn_number]
      );
      await logAudit(client, req.user.id, 'AMAZON_ASN_SHEET', 'amazon_shipment', id,
        { amazon_carton_ids: before, vc_asn: s.vc_asn }, { source: 'asn_sheet', asn_number: template.asn_number, amazon_carton_ids: after, vc_asn_saved: asnSaved, warnings }, req.ip);
      return out;
    });
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="ASN ${template.asn_number} filled.xlsx"`, 'Cache-Control': 'no-store'
    }).send(filled);
  } catch (e) { handleError(e, res, next); }
});

// POST /api/amazon/shipments/:id/submit-asn (ready) and /check-asn (asn_submitted): talk to Amazon.
const asnActions = { 'submit-asn': ['AMAZON_ASN_SUBMIT', asn.submitAsn], 'check-asn': ['AMAZON_ASN_CHECK', asn.checkAsnStatus] };
for (const [path, [action, run]] of Object.entries(asnActions)) {
  router.post(`/shipments/:id/${path}`, requireEdit('shipping'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id);
      const saved = await withTransaction(async (client) => {
        const before = await shipments.loadShipment(client, id);
        const result = await run(client, id);
        const after = await shipments.getShipment(client, id);
        await logAudit(client, req.user.id, action, 'amazon_shipment', id,
          { status: before.status }, { status: after.status, asn_transaction_id: after.asn_transaction_id, ...result }, req.ip);
        return { ...after, asn_result: result };
      });
      res.json(saved);
    } catch (e) { handleError(e, res, next); }
  });
}

// POST /api/amazon/shipments/:id/ready | /draft | /cancel | /reopen: status moves; stock follows.
const moves = { ready: shipments.markReady, draft: shipments.backToDraft, cancel: shipments.cancelShipment, reopen: shipments.reopenRejected };
for (const [action, move] of Object.entries(moves)) {
  router.post(`/shipments/:id/${action}`, requireEdit('shipping'), async (req, res, next) => {
    try {
      const id = uuid.parse(req.params.id);
      const saved = await withTransaction(async (client) => {
        const before = await shipments.getShipment(client, id);
        await move(client, id, req.user.id);
        const after = await shipments.getShipment(client, id);
        await logAudit(client, req.user.id, `AMAZON_SHIPMENT_${action.toUpperCase()}`, 'amazon_shipment', id,
          { status: before.status, shipment_id: before.shipment_id }, { status: after.status, shipment_id: after.shipment_id }, req.ip);
        return after;
      });
      res.json(saved);
    } catch (e) { handleError(e, res, next); }
  });
}

// GET/PUT /api/amazon/settings (admin): ship-from, GS1 prefix, party IDs. Expiry comes from the batch BBD.
router.get('/settings', requireAdmin, async (req, res, next) => {
  try {
    res.json(await shipments.getSettings(req.db));
  } catch (e) { next(e); }
});

router.put('/settings', requireAdmin, async (req, res, next) => {
  try {
    const d = settingsSchema.parse(req.body || {});
    await withTransaction(async (client) => {
      const before = await shipments.getSettings(client);
      await shipments.saveSettings(client, d);
      await logAudit(client, req.user.id, 'UPDATE', 'amazon_settings', null, before, d, req.ip);
    });
    res.json(await shipments.getSettings(req.db));
  } catch (e) { handleError(e, res, next); }
});

module.exports = router;
