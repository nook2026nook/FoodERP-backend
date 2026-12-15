/**
 * QuickBooks item mapping helpers: what a QuickBooks item is (recipe + size + box/bag), and
 * pushing a corrected mapping onto invoice lines that were synced under the old one.
 */
const { withTransaction } = require('../db');
const { logAudit } = require('./audit');
const { allocateLine } = require('./finishedStock');
const { httpError } = require('./stock');

/**
 * Box or bag from a QuickBooks item name, only when the name is clear: "Case" / "Pack 12" / "Box"
 * = box of 12; "Bag" / "Single" = single bag. Both or neither = null (the user must choose).
 */
function inferUnitType(name) {
  const text = String(name || '');
  const box = /\bcases?\b|\bpack\s*12\b|\b12\s*-?\s*pack\b|\bbox(es)?\b/i.test(text);
  const bag = /\bbags?\b|\bsingles?\b/i.test(text);
  if (box === bag) return null;
  return box ? 'box' : 'bag';
}

const describe = (l) => (l.recipe_id ? `${l.recipe_name} ${l.format} ${l.unit_type}` : 'not mapped');

/**
 * Push the mapping onto every shipment line that came from its QuickBooks item.
 * - Lines with no stock allocated yet take the mapping's recipe / size / unit and its item name,
 *   then are allocated oldest batch first like the sync does (what stock allows; the rest stays open).
 * - Lines that already have allocations are never changed here: they come back as needs_unmap_first.
 * dryRun reports the same counts and changes nothing.
 */
async function reapplyMapping(db, mappingId, { dryRun = false, userId = null, ip = null } = {}) {
  const { rows: [mapping] } = await db.query(
    `SELECT m.*, r.name AS recipe_name FROM qbo_item_map m JOIN recipes r ON r.id = m.recipe_id WHERE m.id = $1`, [mappingId]
  );
  if (!mapping) throw httpError(404, 'Mapping not found');

  const { rows: lines } = await db.query(
    `SELECT l.id, l.shipment_id, s.invoice_number, s.customer_name, l.qbo_line_id, l.quantity, l.recipe_id, l.format,
            l.unit_type, l.product_description, l.allocation_status, r.name AS recipe_name,
            (SELECT COUNT(*) FROM shipment_allocations a WHERE a.line_id = l.id)::int AS allocations
       FROM shipment_lines l
       JOIN shipments s ON s.id = l.shipment_id
       LEFT JOIN recipes r ON r.id = l.recipe_id
      WHERE l.qbo_item_id = $1 AND s.source <> 'Amazon'
      ORDER BY s.shipped_at, s.invoice_number, l.created_at`, [mapping.qbo_item_id]
  );

  const target = `${mapping.recipe_name} ${mapping.format} ${mapping.unit_type}`;
  const same = (l) => l.recipe_id === mapping.recipe_id && l.format === mapping.format && l.unit_type === mapping.unit_type;
  const result = {
    dry_run: dryRun,
    mapping: { id: mapping.id, qbo_item_name: mapping.qbo_item_name, recipe_name: mapping.recipe_name, format: mapping.format, unit_type: mapping.unit_type },
    counts: { lines: lines.length, unchanged: 0, to_update: 0, updated: 0, allocated: 0, still_open: 0, needs_unmap_first: 0 },
    changes: [],
    needs_unmap_first: []
  };

  for (const l of lines) {
    if (same(l)) { result.counts.unchanged += 1; continue; }
    if (l.allocations > 0) {
      result.counts.needs_unmap_first += 1;
      result.needs_unmap_first.push({
        shipment_id: l.shipment_id, line_id: l.id, invoice_number: l.invoice_number, customer_name: l.customer_name,
        quantity: l.quantity, current_product: describe(l), should_be: target,
        message: 'Has stock allocated: unmap the line first (it returns the stock), then re-apply'
      });
      continue;
    }
    result.counts.to_update += 1;
    const change = {
      shipment_id: l.shipment_id, line_id: l.id, invoice_number: l.invoice_number, quantity: l.quantity,
      from: describe(l), to: target, allocation_status: null
    };
    result.changes.push(change);
    if (dryRun) continue;

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE shipment_lines SET recipe_id = $2, format = $3, unit_type = $4, product_description = $5 WHERE id = $1`,
        [l.id, mapping.recipe_id, mapping.format, mapping.unit_type, mapping.qbo_item_name]
      );
      const r = await allocateLine(client, l.id, { userId, strict: false, method: 'fifo' });
      change.allocation_status = r.status;
      await logAudit(client, userId, 'QBO_REAPPLY_MAPPING', 'shipment_line', l.id,
        { recipe_id: l.recipe_id, format: l.format, unit_type: l.unit_type, product_description: l.product_description },
        { recipe_id: mapping.recipe_id, format: mapping.format, unit_type: mapping.unit_type, product_description: mapping.qbo_item_name,
          allocation_status: r.status, allocated: r.allocated, shortfall: r.shortfall }, ip);
    });
    result.counts.updated += 1;
    if (change.allocation_status === 'allocated') result.counts.allocated += 1; else result.counts.still_open += 1;
  }
  if (dryRun) result.counts.updated = 0;
  return result;
}

module.exports = { inferUnitType, reapplyMapping };
