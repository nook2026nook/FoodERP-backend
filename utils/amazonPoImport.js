/**
 * Amazon file mode: import the Vendor Central "Export PO items to CSV" file
 * (Orders > Purchase orders > export). One row per PO + product.
 * - Columns are found by header name (case and spacing ignored), never by position.
 * - Each PO is upserted by po_number (a PO that came from the API keeps its id, items and cartons;
 *   only the fields in this file change, and a field the file leaves empty is not erased).
 * - Items match on (PO, vendor SKU = Model number); no match inserts one with item_seq = Model number.
 *   Items missing from the file are never deleted. Numbers are stored as given (received may exceed accepted).
 * - Each PO runs in its own SAVEPOINT: a bad PO is skipped with its reason and the rest still import.
 * - Runs on the caller's transaction: a dry run is the same work, rolled back by the caller.
 * Dates only have a day, so timestamp columns get 12:00 UTC, which shows as the same day in any North American zone.
 */
const { parseCsv } = require('./csv');
const { httpError } = require('./stock');
const { logAudit } = require('./audit');
const { parseVcDate } = require('./amazonVcImport');

const REQUIRED = ['PO', 'Model number', 'ASIN', 'Requested quantity'];
const STATE_MAP = { confirmed: 'Acknowledged', closed: 'Closed', new: 'New' };

const norm = (h) => String(h ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const noon = (iso) => (iso ? new Date(`${iso}T12:00:00Z`).toISOString() : null);

/** Header columns of the PO, from the first non-empty value across its rows. */
const PO_DATE_COLS = [['po_date', 'Order date'], ['ship_window_start', 'Window start'], ['ship_window_end', 'Window end'], ['cancel_deadline', 'Cancellation deadline']];
const PO_TEXT_COLS = [['ship_to_party_id', 'Ship-to location', 50], ['selling_party_id', 'Vendor code', 50], ['freight_terms', 'Freight terms', 50], ['vc_status', 'Status', 1000]];
const ITEM_INT_COLS = [['accepted_qty', 'Accepted quantity'], ['asn_qty', 'ASN quantity'], ['received_qty', 'Received quantity'],
  ['cancelled_qty', 'Cancelled quantity'], ['remaining_qty', 'Remaining quantity']];

const sameVal = (a, b) => {
  if (a == null || b == null) return a == null && b == null;
  if (a instanceof Date) return a.toISOString() === String(b);
  return String(a) === String(b) || (!Number.isNaN(Number(a)) && !Number.isNaN(Number(b)) && Number(a) === Number(b));
};

function readFile(csv) {
  const table = parseCsv(csv);
  if (!table.length) throw httpError(400, 'The file is empty');
  const header = table[0].map(norm);
  const missing = REQUIRED.filter((n) => !header.includes(norm(n)));
  if (missing.length) {
    throw httpError(400, `This is not a Vendor Central PO items export: missing column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`);
  }
  const col = (name) => header.indexOf(norm(name));
  const rows = table.slice(1).map((cells, n) => {
    const raw = {};
    table[0].forEach((h, i) => { if (h.trim()) raw[h.trim()] = (cells[i] ?? '').trim(); });
    const get = (name) => (col(name) < 0 ? '' : (cells[col(name)] ?? '').trim());
    return { line: n + 2, raw, get };
  });
  return rows;
}

/** Whole number, or null for empty; anything else is null plus a warning (nothing is guessed). */
function intOf(text, label, warn) {
  const t = String(text ?? '').trim().replace(/,/g, '');
  if (t === '') return null;
  if (/^-?\d+$/.test(t)) return Number(t);
  warn(`${label} "${text}" is not a whole number and was left empty`);
  return null;
}

function itemValues(r, warn, ctx) {
  const where = `${ctx} line ${r.line}`;
  const v = {
    asin: r.get('ASIN') ? r.get('ASIN').slice(0, 20) : null,
    external_id: r.get('External ID') ? r.get('External ID').slice(0, 50) : null,
    external_id_type: r.get('External ID type') ? r.get('External ID type').slice(0, 20) : null,
    product_name: r.get('Product name') || null,
    availability: r.get('Availability') || null,
    ordered_qty: intOf(r.get('Requested quantity'), `${where}: Requested quantity`, warn),
    ordered_unit: 'Eaches',
    ordered_unit_size: intOf(r.get('Case size'), `${where}: Case size`, warn),
    currency: r.get('Currency') ? r.get('Currency').slice(0, 3).toUpperCase() : null
  };
  for (const [key, name] of ITEM_INT_COLS) v[key] = intOf(r.get(name), `${where}: ${name}`, warn);
  const cost = r.get('Cost').replace(/,/g, '');
  if (cost === '') v.net_cost = null;
  else if (/^\d+(\.\d+)?$/.test(cost)) v.net_cost = Number(cost);
  else { warn(`${where}: Cost "${r.get('Cost')}" is not a number and was left empty`); v.net_cost = null; }
  const exp = r.get('Expected date');
  v.expected_date = exp ? parseVcDate(exp) : null;
  if (exp && !v.expected_date) warn(`${where}: Expected date "${exp}" was not understood and was left empty`);
  return v;
}

const ITEM_COLS = ['asin', 'external_id', 'external_id_type', 'product_name', 'availability', 'ordered_qty', 'ordered_unit', 'ordered_unit_size',
  'accepted_qty', 'asn_qty', 'received_qty', 'cancelled_qty', 'remaining_qty', 'net_cost', 'currency', 'expected_date'];

async function importPoItems(client, csv, { userId, ip, dryRun = false }) {
  const rows = readFile(csv);
  const result = {
    dry_run: dryRun, created: [], updated: [], skipped: [], unmapped_skus: [], warnings: [], details: [],
    totals: { pos: 0, lines: 0, cancelled_lines: 0 }
  };
  const warn = (m) => result.warnings.push(m);

  const groups = new Map();
  for (const r of rows) {
    const po = r.get('PO');
    if (!po) { warn(`Line ${r.line} has no PO and was ignored`); continue; }
    if (!groups.has(po)) groups.set(po, []);
    groups.get(po).push(r);
  }

  const skus = [...new Set(rows.map((r) => r.get('Model number')).filter(Boolean))];
  const { rows: maps } = skus.length
    ? await client.query('SELECT vendor_sku, recipe_id, format, unit_type FROM amazon_item_map WHERE vendor_sku = ANY($1)', [skus])
    : { rows: [] };
  const mapBySku = new Map(maps.map((m) => [m.vendor_sku, m]));
  const unmapped = new Map();

  for (const [poNumber, prs] of groups) {
    await client.query('SAVEPOINT vc_po');
    try {
      const first = (name) => prs.map((r) => r.get(name)).find(Boolean) || '';
      const { rows: [existing] } = await client.query('SELECT * FROM amazon_purchase_orders WHERE po_number = $1 FOR UPDATE', [poNumber]);

      // Header fields: only what the file has.
      const next = {};
      const days = {};
      for (const [key, name, max] of PO_TEXT_COLS) if (first(name)) next[key] = first(name).slice(0, max);
      for (const [key, name] of PO_DATE_COLS) {
        if (!first(name)) continue;
        const iso = parseVcDate(first(name));
        if (iso) { next[key] = noon(iso); days[key] = iso; } else warn(`PO ${poNumber}: ${name} "${first(name)}" was not understood and was left unchanged`);
      }
      const statusText = first('Status');
      const mapped = STATE_MAP[statusText.trim().toLowerCase()];
      if (mapped) next.po_state = mapped;
      else {
        if (statusText) warn(`PO ${poNumber}: status "${statusText}" is not known; the PO state was ${existing ? 'kept' : 'set to New'}`);
        if (!existing) next.po_state = 'New';
      }
      next.source = 'file';

      let poId;
      const changed = [];
      const raw = JSON.stringify({ source: 'vc_po_export', rows: prs.map((r) => r.raw) });
      if (!existing) {
        const cols = Object.keys(next);
        const { rows: [ins] } = await client.query(
          `INSERT INTO amazon_purchase_orders (po_number, ${cols.join(', ')}, raw, vc_imported_at)
           VALUES ($1, ${cols.map((c, n) => `$${n + 2}`).join(', ')}, $${cols.length + 2}::jsonb, NOW()) RETURNING id`,
          [poNumber, ...cols.map((c) => next[c]), raw]
        );
        poId = ins.id;
      } else {
        poId = existing.id;
        for (const c of Object.keys(next)) if (!sameVal(existing[c], next[c])) changed.push(c);
        const cols = Object.keys(next);
        await client.query(
          `UPDATE amazon_purchase_orders SET ${cols.map((c, n) => `${c} = $${n + 2}`).join(', ')}, raw = $${cols.length + 2}::jsonb,
                  vc_imported_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [poId, ...cols.map((c) => next[c]), raw]
        );
      }

      // Items.
      let itemsChanged = false;
      const lines = [];
      const seen = new Set();
      for (const r of prs) {
        const sku = r.get('Model number') || r.get('ASIN');
        if (!sku) { warn(`PO ${poNumber} line ${r.line}: no Model number and no ASIN, line ignored`); continue; }
        if (seen.has(sku)) { warn(`PO ${poNumber} line ${r.line}: ${sku} appears twice in this PO, the second line was ignored`); continue; }
        seen.add(sku);
        const v = itemValues(r, warn, `PO ${poNumber}`);
        const map = mapBySku.get(sku);
        if (!map) unmapped.set(sku, { vendor_sku: sku, asin: v.asin, product_name: v.product_name });
        const cancelled = /cancel/i.test(v.availability || '');
        result.totals.lines += 1;
        if (cancelled) result.totals.cancelled_lines += 1;
        lines.push({
          vendor_sku: sku, asin: v.asin, product_name: v.product_name, availability: v.availability, cancelled,
          mapped: Boolean(map), requested: v.ordered_qty, accepted: v.accepted_qty, asn: v.asn_qty, received: v.received_qty,
          cancelled_qty: v.cancelled_qty, remaining: v.remaining_qty, expected_date: v.expected_date
        });

        const { rows: [item] } = await client.query(
          `SELECT * FROM amazon_po_items WHERE po_id = $1 AND (vendor_sku = $2 OR item_seq = $2)
            ORDER BY (vendor_sku = $2) DESC, created_at LIMIT 1`, [poId, sku]
        );
        const withMap = { ...v, recipe_id: map?.recipe_id || null, format: map?.format || null, unit_type: map?.unit_type || null };
        if (!item) {
          const cols = [...ITEM_COLS, 'recipe_id', 'format', 'unit_type'];
          await client.query(
            `INSERT INTO amazon_po_items (po_id, item_seq, vendor_sku, ${cols.join(', ')}, raw, vc_imported_at)
             VALUES ($1, $2, $3, ${cols.map((c, n) => `$${n + 4}`).join(', ')}, $${cols.length + 4}::jsonb, NOW())`,
            [poId, sku.slice(0, 20), sku.slice(0, 100), ...cols.map((c) => withMap[c]), JSON.stringify(r.raw)]
          );
          itemsChanged = true;
        } else {
          if (ITEM_COLS.some((c) => !sameVal(item[c], withMap[c])) || item.vendor_sku !== sku) itemsChanged = true;
          const cols = [...ITEM_COLS, 'recipe_id', 'format', 'unit_type'];
          await client.query(
            `UPDATE amazon_po_items SET vendor_sku = $2, ${cols.map((c, n) => `${c} = $${n + 3}`).join(', ')}, raw = $${cols.length + 3}::jsonb,
                    vc_imported_at = NOW() WHERE id = $1`,
            [item.id, sku, ...cols.map((c) => withMap[c]), JSON.stringify(r.raw)]
          );
        }
      }
      if (itemsChanged) changed.push('items');

      if (!dryRun) {
        await logAudit(client, userId, existing ? 'UPDATE' : 'CREATE', 'amazon_po', poId,
          existing ? { changed } : null, { po_number: poNumber, lines: seen.size, source: 'vc_po_import', changed }, ip);
      }
      await client.query('RELEASE SAVEPOINT vc_po');
      if (existing) result.updated.push({ po: poNumber, changed }); else result.created.push(poNumber);
      // What the preview screen shows for this PO.
      result.details.push({
        po: poNumber, action: existing ? 'update' : 'create', changed, vc_status: next.vc_status || null, fc: next.ship_to_party_id || existing?.ship_to_party_id || null,
        window_start: days.ship_window_start || null, window_end: days.ship_window_end || null, cancel_deadline: days.cancel_deadline || null, lines
      });
      result.totals.pos += 1;
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT vc_po');
      result.skipped.push({ po: poNumber, reason: e.message });
    }
  }
  result.unmapped_skus = [...unmapped.values()].sort((a, b) => a.vendor_sku.localeCompare(b.vendor_sku));
  return result;
}

module.exports = { importPoItems, readFile };
