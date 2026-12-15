/**
 * Amazon file mode: import the Vendor Central "shipment details" export (Shipments > Download).
 * One ARN can span several rows (one per PO / ASIN), so rows are grouped by ARN.
 * Per ARN, in this order:
 *   1. a shipment already has the ARN        -> update its Amazon fields ("updated")
 *   2. a draft for the same FC holds exactly these POs and has no ARN -> attach the ARN ("attached")
 *   3. otherwise                             -> new draft for the POs we know ("created")
 * It never touches cartons, stock or status (beyond creating a draft). Unknown POs are only reported.
 * Shipment-level columns repeat on each row of an ARN: the first non-empty value is used, not a sum.
 */
const { parseCsv } = require('./csv');
const { httpError } = require('./stock');
const { logAudit } = require('./audit');
const shipments = require('./amazonShipments');

const REQUIRED = ['PO ID', 'ARN', 'Ship to'];
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const KG_PER_LB = 0.45359237;

const norm = (h) => String(h ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/** "Fri, Dec 18, 2026 EST" (or 2026-12-18) -> '2026-12-18'; anything else -> null. The time zone word is ignored. */
function parseVcDate(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  let y; let m; let d;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const dmy = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/); // 07-Dec-2026 (PO items export)
  if (iso) [, y, m, d] = iso.map(Number);
  else if (dmy && MONTHS[dmy[2].toLowerCase()]) { y = Number(dmy[3]); m = MONTHS[dmy[2].toLowerCase()]; d = Number(dmy[1]); }
  else {
    const t = s.match(/([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
    if (!t || !MONTHS[t[1].toLowerCase()]) return null;
    y = Number(t[3]); m = MONTHS[t[1].toLowerCase()]; d = Number(t[2]);
  }
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** "32 lbs" -> { value: 32, unit: 'lbs' }; "14.5 kg" -> { value: 14.5, unit: 'kg' }; no unit = lbs. */
function parseWeight(text) {
  const m = String(text ?? '').trim().match(/^([\d,]*\.?\d+)\s*(lbs?|pounds?|kgs?|kilograms?)?$/i);
  if (!m) return null;
  const unit = /^k/i.test(m[2] || '') ? 'kg' : 'lbs';
  return { value: Number(m[1].replace(/,/g, '')), unit };
}
const weightLbs = (w) => (w ? Math.round((w.unit === 'kg' ? w.value / KG_PER_LB : w.value) * 100) / 100 : null);

/** "1 CuFt" -> 1 */
function parseCuft(text) {
  const m = String(text ?? '').trim().match(/^([\d,]*\.?\d+)\s*(cu\.?\s?ft|cubic feet)?$/i);
  return m ? Number(m[1].replace(/,/g, '')) : null;
}

/** First part of "YYZ7,YYZ7,12724 Coleraine Drive, Bolton,L7E 4L8" -> 'YYZ7'. */
const fcOf = (shipTo) => String(shipTo ?? '').split(',')[0].trim().toUpperCase();

const intOrNull = (t) => (/^\d+$/.test(String(t ?? '').trim()) ? Number(String(t).trim()) : null);

/** CSV text -> Map of ARN -> { arn, fc, po_numbers, rows } plus rows that have no ARN. */
function groupRows(csv) {
  const table = parseCsv(csv);
  if (!table.length) throw httpError(400, 'The file is empty');
  const header = table[0].map(norm);
  const missing = REQUIRED.filter((name) => !header.includes(norm(name)));
  if (missing.length) {
    throw httpError(400, `This is not a Vendor Central shipment details file: missing column${missing.length > 1 ? 's' : ''} ${missing.join(', ')}`);
  }
  const col = (name) => header.indexOf(norm(name));
  const groups = new Map();
  const noArn = [];
  table.slice(1).forEach((cells, n) => {
    // Unknown columns are kept in the raw row; known ones are read by header name, never by position.
    const raw = {};
    table[0].forEach((h, i) => { if (h.trim()) raw[h.trim()] = (cells[i] ?? '').trim(); });
    const get = (name) => (col(name) < 0 ? '' : (cells[col(name)] ?? '').trim());
    const arn = get('ARN');
    const po = get('PO ID');
    if (!arn) { noArn.push({ arn: null, reason: `Row ${n + 2} (PO ${po || '?'}) has no ARN` }); return; }
    if (!po) { noArn.push({ arn, reason: `Row ${n + 2} has no PO ID` }); return; }
    if (!groups.has(arn)) groups.set(arn, { arn, rows: [], po_numbers: [], first: {} });
    const g = groups.get(arn);
    g.rows.push(raw);
    if (!g.po_numbers.includes(po)) g.po_numbers.push(po);
    // First non-empty value wins for every shipment-level column.
    for (const name of ['Ship to', 'Status', 'ASN', 'Scheduled pick up', 'Requested pick up', 'Estimated delivery date',
      'Total cartons', 'Total weight', 'Total volume', 'Carrier SCAC', 'Carrier name', 'Mode']) {
      if (!g.first[name] && get(name)) g.first[name] = get(name);
    }
  });
  return { groups: [...groups.values()], noArn };
}

/** Columns of amazon_shipments the file can set. A column is only set when the file has a value for it. */
function fieldsOf(g) {
  const f = g.first;
  const out = {};
  const set = (k, v) => { if (v !== null && v !== undefined && v !== '') out[k] = v; };
  set('vc_status', f.Status);
  set('vc_asn', f.ASN && f.ASN.slice(0, 50));
  set('carrier', f['Carrier name'] && f['Carrier name'].slice(0, 100));
  const scac = String(f['Carrier SCAC'] || '').toUpperCase();
  if (/^[A-Z]{2,4}$/.test(scac)) out.carrier_scac = scac;
  const mode = String(f.Mode || '').toUpperCase();
  if (mode === 'SP' || mode === 'LTL') out.mode = mode;
  set('requested_pickup_date', parseVcDate(f['Requested pick up']));
  set('scheduled_pickup_date', parseVcDate(f['Scheduled pick up']));
  set('estimated_delivery_date', parseVcDate(f['Estimated delivery date']));
  set('total_cartons_vc', intOrNull(f['Total cartons']));
  set('estimated_weight_lbs', weightLbs(parseWeight(f['Total weight'])));
  set('total_volume_cuft', parseCuft(f['Total volume']));
  return out;
}

const NUMERIC = new Set(['total_cartons_vc', 'estimated_weight_lbs', 'total_volume_cuft']);
const sameValue = (col, a, b) => (NUMERIC.has(col) ? Number(a) === Number(b) : String(a ?? '') === String(b ?? ''));

async function applyFields(client, id, arn, fields, rows) {
  const cols = Object.keys(fields);
  const sets = cols.map((c, n) => `${c} = $${n + 3}`);
  await client.query(
    `UPDATE amazon_shipments SET arn = $2, ${sets.length ? `${sets.join(', ')}, ` : ''}vc_import = $${cols.length + 3}::jsonb,
            vc_imported_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [id, arn, ...cols.map((c) => fields[c]), JSON.stringify(rows)]
  );
}

/**
 * Import the file. Everything runs on `client` (a transaction): the caller rolls back for a dry run.
 * Returns { created, updated, attached, skipped, unknown_pos }.
 */
async function importShipmentDetails(client, csv, { userId, ip }) {
  const { groups, noArn } = groupRows(csv);
  const result = { created: [], updated: [], attached: [], skipped: [...noArn], unknown_pos: [] };

  const allPos = [...new Set(groups.flatMap((g) => g.po_numbers))];
  const { rows: known } = allPos.length
    ? await client.query('SELECT po_number FROM amazon_purchase_orders WHERE po_number = ANY($1)', [allPos])
    : { rows: [] };
  const knownSet = new Set(known.map((p) => p.po_number));
  const unknown = new Set();

  for (const g of groups) {
    const fc = fcOf(g.first['Ship to']);
    const fields = fieldsOf(g);
    // What the preview screen shows for this ARN.
    const info = {
      fc, vc_status: fields.vc_status || null, requested_pickup_date: fields.requested_pickup_date || null,
      scheduled_pickup_date: fields.scheduled_pickup_date || null, carrier: fields.carrier || null,
      total_cartons: fields.total_cartons_vc ?? null, weight_lbs: fields.estimated_weight_lbs ?? null,
      volume_cuft: fields.total_volume_cuft ?? null
    };
    const knownPos = g.po_numbers.filter((p) => knownSet.has(p));
    g.po_numbers.filter((p) => !knownSet.has(p)).forEach((p) => unknown.add(p));

    await client.query('SAVEPOINT vc_arn');
    try {
      const { rows: [existing] } = await client.query('SELECT * FROM amazon_shipments WHERE arn = $1 ORDER BY created_at LIMIT 1 FOR UPDATE', [g.arn]);
      if (existing) {
        const changed = Object.keys(fields).filter((c) => !sameValue(c, existing[c], fields[c]));
        await applyFields(client, existing.id, g.arn, fields, g.rows);
        const before = Object.fromEntries(changed.map((c) => [c, existing[c]]));
        const after = Object.fromEntries(changed.map((c) => [c, fields[c]]));
        await logAudit(client, userId, 'UPDATE', 'amazon_shipment', existing.id, before, { arn: g.arn, ...after, source: 'vc_import' }, ip);
        result.updated.push({ arn: g.arn, shipment_id: existing.id, status: existing.status, changed, po_numbers: g.po_numbers, info });
      } else {
        // A draft for the same FC with exactly these POs and no ARN yet.
        let target = null;
        if (g.po_numbers.length === knownPos.length) {
          const { rows: drafts } = await client.query(
            `SELECT s.id, array_agg(p.po_number ORDER BY p.po_number) AS pos
               FROM amazon_shipments s
               JOIN amazon_shipment_pos sp ON sp.amazon_shipment_id = s.id
               JOIN amazon_purchase_orders p ON p.id = sp.po_id
              WHERE s.status = 'draft' AND s.arn IS NULL AND s.ship_to_party_id = $1
              GROUP BY s.id ORDER BY s.created_at`, [fc]
          );
          const want = [...g.po_numbers].sort().join('|');
          target = drafts.find((d) => d.pos.join('|') === want) || null;
        }
        if (target) {
          await applyFields(client, target.id, g.arn, fields, g.rows);
          await logAudit(client, userId, 'UPDATE', 'amazon_shipment', target.id, { arn: null }, { arn: g.arn, ...fields, source: 'vc_import' }, ip);
          result.attached.push({ arn: g.arn, shipment_id: target.id, po_numbers: g.po_numbers, info });
        } else if (!knownPos.length) {
          result.skipped.push({ arn: g.arn, reason: `None of its purchase orders (${g.po_numbers.join(', ')}) is in the ERP yet`, po_numbers: g.po_numbers, info });
        } else {
          const id = await shipments.createShipment(client, knownPos, userId);
          await applyFields(client, id, g.arn, fields, g.rows);
          await logAudit(client, userId, 'CREATE', 'amazon_shipment', id, null, { arn: g.arn, po_numbers: knownPos, ...fields, source: 'vc_import' }, ip);
          result.created.push({ arn: g.arn, shipment_id: id, po_numbers: knownPos, info });
        }
      }
      await client.query('RELEASE SAVEPOINT vc_arn');
    } catch (e) {
      await client.query('ROLLBACK TO SAVEPOINT vc_arn');
      if (!e.status) throw e;
      result.skipped.push({ arn: g.arn, reason: e.message, po_numbers: g.po_numbers, info });
    }
  }
  result.unknown_pos = [...unknown].sort();
  return result;
}

module.exports = { importShipmentDetails, groupRows, fieldsOf, parseVcDate, parseWeight, weightLbs, parseCuft, fcOf };
