const express = require('express');
const { z } = require('zod');
const { authenticate, requireMenuAccess, requireEdit } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { withTransaction } = require('../db');
const {
  lockBatches, refreshShipStatus, allocateLine, releaseLine
} = require('../utils/finishedStock');
const { requireAdmin } = require('../middleware/auth');
const { httpError } = require('../utils/stock');
const { applyMappings } = require('../utils/qboSync');
const { inferUnitType } = require('../utils/qboMapping');

const router = express.Router();
router.use(authenticate, requireMenuAccess('shipping', 'reports', 'recall'));

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const shipmentSchema = z.object({
  customer_name: z.string().trim().min(1).max(255),
  invoice_number: z.string().trim().min(1).max(100),
  shipped_at: date.optional(),
  lines: z.array(z.object({
    recipe_id: z.string().uuid(),
    format: z.enum(['575g', '312g']),
    unit_type: z.enum(['box', 'bag']),
    quantity: z.number().int().positive(),
    // Optional: ship from this batch only; otherwise oldest released batch first.
    batch_id: z.string().uuid().nullable().optional()
  })).min(1)
});

// Amazon shipments follow their carton plan; they change only from the Amazon screen.
async function rejectAmazonLine(client, lineId) {
  const { rows: [s] } = await client.query(
    'SELECT s.source FROM shipment_lines l JOIN shipments s ON s.id = l.shipment_id WHERE l.id = $1', [lineId]
  );
  if (s?.source === 'Amazon') throw httpError(409, 'Amazon shipment lines follow their carton plan; change them from the Amazon screen');
}

function handleError(e, res, next) {
  if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
  if (e.status) return res.status(e.status).json({ error: e.message });
  return next(e);
}

/** Shipments with their lines and the batches each line came from. */
async function listShipments(db, { id = null, from = null, to = null } = {}) {
  const { rows: shipments } = await db.query(
    `SELECT * FROM shipments
      WHERE ($1::uuid IS NULL OR id = $1)
        AND ($2::date IS NULL OR shipped_at >= $2) AND ($3::date IS NULL OR shipped_at <= $3)
      ORDER BY shipped_at DESC, created_at DESC`, [id, from, to]
  );
  if (!shipments.length) return [];
  const ids = shipments.map(s => s.id);
  const { rows: lines } = await db.query(
    `SELECT l.*, r.name AS recipe_name
       FROM shipment_lines l LEFT JOIN recipes r ON r.id = l.recipe_id
      WHERE l.shipment_id = ANY($1::uuid[])
      -- Invoice order: QuickBooks line number, then manual lines in entry order.
      ORDER BY NULLIF(regexp_replace(COALESCE(l.qbo_line_id, ''), '[^0-9]', '', 'g'), '')::bigint NULLS LAST, l.created_at`, [ids]
  );
  const { rows: allocs } = await db.query(
    `SELECT a.line_id, a.batch_id, b.batch_number, a.boxes, a.bags, a.method
       FROM shipment_allocations a JOIN production_batches b ON b.id = a.batch_id
      WHERE a.line_id = ANY($1::uuid[])
      ORDER BY b.batch_number`, [lines.map(l => l.id)]
  );
  for (const l of lines) l.allocations = allocs.filter(a => a.line_id === l.id);
  for (const s of shipments) s.lines = lines.filter(l => l.shipment_id === s.id);
  return shipments;
}

router.get('/', async (req, res, next) => {
  try {
    const q = z.object({ from: date.optional(), to: date.optional() }).parse(req.query);
    res.json(await listShipments(req.db, { from: q.from || null, to: q.to || null }));
  } catch (e) { handleError(e, res, next); }
});

// POST /api/shipments — manual dispatch. Each line is allocated to released
// batches in one transaction; nothing is saved if any line lacks stock.
router.post('/', requireEdit('shipping'), async (req, res, next) => {
  try {
    const d = shipmentSchema.parse(req.body);
    const shipment = await withTransaction(async (client) => {
      const recipes = await client.query('SELECT id, name FROM recipes WHERE id = ANY($1::uuid[])', [d.lines.map(l => l.recipe_id)]);
      const recipeName = Object.fromEntries(recipes.rows.map(r => [r.id, r.name]));

      // The same dispatch saved moments ago = a double click or retry; it would take the stock twice.
      // One invoice may still have several different dispatches.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`invoice:${d.invoice_number}`]);
      const key = (lines) => lines.map((l) => [l.recipe_id, l.format, l.unit_type, Number(l.quantity)].join('|')).sort().join(';');
      const recent = await client.query(
        `SELECT json_agg(l) AS lines FROM shipments s JOIN shipment_lines l ON l.shipment_id = s.id
          WHERE s.invoice_number = $1 AND s.customer_name = $2 AND s.source = 'Manual'
            AND s.created_at > NOW() - INTERVAL '60 seconds' GROUP BY s.id`, [d.invoice_number, d.customer_name]);
      if (recent.rows.some((r) => key(r.lines) === key(d.lines))) {
        throw httpError(409, `Invoice ${d.invoice_number} was just dispatched with the same items. If this is a second dispatch, wait a minute and save again.`);
      }

      const header = await client.query(
        `INSERT INTO shipments (invoice_number, customer_name, shipped_at, source, qbo_sync_status)
         VALUES ($1,$2,COALESCE($3::date, CURRENT_DATE),'Manual','NOT_REQUIRED') RETURNING id`,
        [d.invoice_number, d.customer_name, d.shipped_at || null]
      );
      const shipmentId = header.rows[0].id;

      for (const line of d.lines) {
        if (!recipeName[line.recipe_id]) throw httpError(400, 'Recipe not found');
        const { rows } = await client.query(
          `INSERT INTO shipment_lines (shipment_id, recipe_id, format, unit_type, quantity, product_description)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
          [shipmentId, line.recipe_id, line.format, line.unit_type, line.quantity, `${recipeName[line.recipe_id]} ${line.format}`]
        );
        await allocateLine(client, rows[0].id, {
          batchId: line.batch_id || null, userId: req.user.id, strict: true, method: line.batch_id ? 'manual' : 'fifo'
        });
      }

      const [saved] = await listShipments(client, { id: shipmentId });
      await logAudit(client, req.user.id, 'CREATE', 'shipment', shipmentId, null, saved, req.ip);
      return saved;
    });
    res.status(201).json(shipment);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/shipments/open-lines — QuickBooks lines not fully allocated (unmapped item or short stock).
router.get('/open-lines', requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await req.db.query(
      `SELECT l.id, l.shipment_id, s.invoice_number, s.customer_name, s.shipped_at, s.source,
              l.qbo_item_id, l.product_description, l.recipe_id, l.format, l.unit_type, l.quantity, l.allocation_status,
              COALESCE((SELECT SUM(CASE WHEN l.unit_type = 'box' THEN a.boxes ELSE a.bags END)
                          FROM shipment_allocations a WHERE a.line_id = l.id), 0)::int AS allocated
         FROM shipment_lines l JOIN shipments s ON s.id = l.shipment_id
        WHERE l.allocation_status <> 'allocated'
        ORDER BY s.shipped_at, s.invoice_number`
    );
    res.json(rows);
  } catch (e) { next(e); }
});

// POST /api/shipments/lines/:id/allocate { batch_id? } — admin override: allocate what is
// still open on a line, oldest batch first or from one chosen batch.
router.post('/lines/:id/allocate', requireAdmin, async (req, res, next) => {
  try {
    const { batch_id: batchId } = z.object({ batch_id: z.string().uuid().nullable().optional() }).parse(req.body || {});
    const result = await withTransaction(async (client) => {
      await rejectAmazonLine(client, req.params.id);
      const r = await allocateLine(client, req.params.id, { batchId: batchId || null, userId: req.user.id, method: 'manual' });
      await logAudit(client, req.user.id, 'ALLOCATE', 'shipment_line', req.params.id, null, { batch_id: batchId || null, ...r }, req.ip);
      return r;
    });
    res.json(result);
  } catch (e) { handleError(e, res, next); }
});

// PUT /api/shipments/lines/:id/batch { batch_id, format, unit_type? } — map one invoice line
// (QuickBooks or manual) to a production batch: its previous allocations are released and the
// line is allocated from that batch. A line with no product yet takes the batch's formulation.
// For an Administrator, a QuickBooks item with no item mapping is remembered so later
// invoices of that item map automatically (open lines of it are mapped now, oldest batch first).
router.put('/lines/:id/batch', requireEdit('shipping'), async (req, res, next) => {
  try {
    const d = z.object({
      batch_id: z.string().uuid(),
      format: z.enum(['575g', '312g']),
      unit_type: z.enum(['box', 'bag']).optional()
    }).parse(req.body || {});

    const result = await withTransaction(async (client) => {
      const { rows: [line] } = await client.query(
        'SELECT * FROM shipment_lines WHERE id = $1 FOR UPDATE', [req.params.id]
      );
      if (!line) throw httpError(404, 'Shipment line not found');
      await rejectAmazonLine(client, line.id);
      const { rows: [batch] } = await client.query(
        `SELECT b.id, b.batch_number, b.recipe_id, r.name AS recipe_name
           FROM production_batches b JOIN recipes r ON r.id = b.recipe_id WHERE b.id = $1`, [d.batch_id]
      );
      if (!batch) throw httpError(404, 'Batch not found');

      // A line whose product is known (from the QuickBooks item map or a manual entry) keeps
      // its flavor and size: mapping it to another flavor's batch would rename the invoice line
      // and take stock from the wrong product.
      if (line.recipe_id && line.recipe_id !== batch.recipe_id) {
        const { rows: [own] } = await client.query('SELECT name FROM recipes WHERE id = $1', [line.recipe_id]);
        throw httpError(409, `This invoice line is ${own?.name || 'another flavor'}; choose a ${own?.name || 'matching'} batch, not ${batch.recipe_name}`);
      }
      if (line.format && line.format !== d.format) {
        throw httpError(409, `This invoice line is ${line.format}; choose ${line.format} stock of the batch`);
      }

      // Never a silent box: the line's unit, the one sent, or what the QuickBooks item name clearly says.
      const unitType = line.unit_type || d.unit_type || inferUnitType(line.product_description);
      if (!unitType) {
        throw httpError(400, 'Choose box or single bag for this line: the QuickBooks item name does not say which it is');
      }
      await releaseLine(client, line.id);
      await client.query(
        'UPDATE shipment_lines SET recipe_id = $1, format = $2, unit_type = $3 WHERE id = $4',
        [batch.recipe_id, d.format, unitType, line.id]
      );
      const r = await allocateLine(client, line.id, { batchId: batch.id, userId: req.user.id, method: 'manual' });

      let remembered = false;
      if (line.qbo_item_id && req.user.role === 'Administrator') {
        const ins = await client.query(
          `INSERT INTO qbo_item_map (qbo_item_id, qbo_item_name, recipe_id, format, unit_type)
           VALUES ($1,$2,$3,$4,$5) ON CONFLICT (qbo_item_id) DO NOTHING RETURNING *`,
          [line.qbo_item_id, (line.product_description || batch.recipe_name).slice(0, 255), batch.recipe_id, d.format, unitType]
        );
        if (ins.rows.length) {
          remembered = true;
          await logAudit(client, req.user.id, 'UPSERT', 'qbo_item_map', ins.rows[0].id, null, ins.rows[0], req.ip);
        }
      }
      await logAudit(client, req.user.id, 'MAP_BATCH', 'shipment_line', line.id,
        { recipe_id: line.recipe_id, format: line.format, unit_type: line.unit_type, allocation_status: line.allocation_status },
        { batch_id: batch.id, batch_number: batch.batch_number, recipe_id: batch.recipe_id, format: d.format, unit_type: unitType, ...r }, req.ip);
      return { ...r, batch_number: batch.batch_number, recipe_name: batch.recipe_name, remembered };
    });

    const applied = result.remembered ? await applyMappings(req.db, req.user.id) : null;
    res.json({ ...result, applied });
  } catch (e) { handleError(e, res, next); }
});

// POST /api/shipments/lines/:id/release — admin override: undo a line's allocations to re-allocate them.
router.post('/lines/:id/release', requireAdmin, async (req, res, next) => {
  try {
    const removed = await withTransaction(async (client) => {
      await rejectAmazonLine(client, req.params.id);
      const n = await releaseLine(client, req.params.id);
      await logAudit(client, req.user.id, 'RELEASE_ALLOCATION', 'shipment_line', req.params.id, null, { removed: n }, req.ip);
      return n;
    });
    res.json({ removed });
  } catch (e) { handleError(e, res, next); }
});

// POST /api/shipments/lines/:id/unmap { reset_product? } — take a line's stock back (its allocations are removed and
// the batches get it again) so it can be mapped again. With reset_product (QuickBooks lines only) the line also
// forgets its recipe / size / unit, so it can be mapped to any batch; without it, POST /qbo/item-mappings/:id/reapply
// puts the corrected mapping on the line.
router.post('/lines/:id/unmap', requireEdit('shipping'), async (req, res, next) => {
  try {
    const d = z.object({ reset_product: z.boolean().optional() }).parse(req.body || {});
    const result = await withTransaction(async (client) => {
      await rejectAmazonLine(client, req.params.id);
      const { rows: [line] } = await client.query('SELECT * FROM shipment_lines WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!line) throw httpError(404, 'Shipment line not found');
      if (d.reset_product && !line.qbo_item_id) {
        throw httpError(409, 'Only QuickBooks invoice lines can forget their product; remove a manual dispatch from its shipment instead');
      }
      const removed = await releaseLine(client, line.id);
      if (d.reset_product) {
        await client.query(
          "UPDATE shipment_lines SET recipe_id = NULL, format = NULL, unit_type = NULL, allocation_status = 'unallocated' WHERE id = $1", [line.id]
        );
      }
      await logAudit(client, req.user.id, 'UNMAP_LINE', 'shipment_line', line.id,
        { recipe_id: line.recipe_id, format: line.format, unit_type: line.unit_type, allocation_status: line.allocation_status },
        { allocations_removed: removed, product_reset: Boolean(d.reset_product) }, req.ip);
      return { removed, product_reset: Boolean(d.reset_product) };
    });
    res.json(result);
  } catch (e) { handleError(e, res, next); }
});

// DELETE /api/shipments/:id — manual dispatches only; stock returns to the batches.
// Boxes opened automatically for the shipment stay opened (as loose bags).
router.delete('/:id', requireEdit('shipping'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      const [before] = await listShipments(client, { id: req.params.id });
      if (!before) throw httpError(404, 'Shipment not found');
      if (before.source !== 'Manual') {
        throw httpError(409, before.source === 'Amazon'
          ? 'Amazon shipments are reversed from the Amazon screen (back to draft, or cancel)'
          : 'QuickBooks shipments are removed by voiding the invoice in QuickBooks');
      }
      const batchIds = before.lines.flatMap(l => l.allocations.map(a => a.batch_id));
      await lockBatches(client, batchIds);
      await client.query('DELETE FROM shipments WHERE id = $1', [req.params.id]);
      await refreshShipStatus(client, batchIds);
      await logAudit(client, req.user.id, 'DELETE', 'shipment', req.params.id, before, null, req.ip);
    });
    res.json({ message: 'Shipment deleted; stock returned to its batches' });
  } catch (e) { handleError(e, res, next); }
});

module.exports = router;
