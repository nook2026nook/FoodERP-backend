/**
 * Amazon shipments: POs going to one FC, packed into cartons from production batches.
 * - draft: a carton plan only; no stock moves.
 * - ready: one ERP shipment (source 'Amazon') with lines + allocations from the carton
 *   batches, so stock is deducted and FSMA recall sees Amazon as a customer.
 * - back to draft / cancel: that ERP shipment is deleted and its stock returns.
 * Lot = batch_number; expiry = the batch's best before date unless typed in per carton line.
 * Nothing is guessed: no expiry, no "ready".
 */
const { httpError } = require('./stock');
const { lockBatches, shippableStock, allocateLine, refreshShipStatus } = require('./finishedStock');
const { BAGS_PER_BOX } = require('./production');
const { nextSscc, ssccSettings, PREFIX_KEY, EXTENSION_KEY } = require('./sscc');

const SHIP_FROM_KEY = 'amazon_ship_from';
const SHIP_FROM_PARTY_KEY = 'amazon_ship_from_party_id';
const SELLING_PARTY_KEY = 'amazon_selling_party_id';
const GRAMS_PER_LB = 453.59237;

// Client: one Amazon unit = one single bag (so Amazon SKUs map to unit_type 'bag'); a case holds unit_size units.
const stockUnitsPer = (item) => (item.ordered_unit === 'Cases' ? (item.ordered_unit_size || 1) : 1);
/** The most that may ship for a PO item: the accepted quantity once Amazon sets it, else ordered. */
const limitOf = (item) => item.accepted_qty ?? item.ordered_qty ?? 0;
const itemLabel = (i) => `PO ${i.po_number} item ${i.item_seq}${i.vendor_sku ? ` (${i.vendor_sku})` : ''}`;

async function getSettings(db) {
  const { rows } = await db.query('SELECT key, value FROM app_settings WHERE key = ANY($1)', [[SHIP_FROM_KEY, SHIP_FROM_PARTY_KEY, SELLING_PARTY_KEY]]);
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  // Vendor codes seen on POs: the selling party used when the setting is empty.
  const { rows: parties } = await db.query(
    'SELECT DISTINCT selling_party_id FROM amazon_purchase_orders WHERE selling_party_id IS NOT NULL ORDER BY selling_party_id'
  );
  return {
    ship_from: v[SHIP_FROM_KEY] || null,
    ...(await ssccSettings(db)),
    amazon_ship_from_party_id: v[SHIP_FROM_PARTY_KEY] || null,
    amazon_selling_party_id: v[SELLING_PARTY_KEY] || null,
    po_selling_party_ids: parties.map((p) => p.selling_party_id)
  };
}

async function saveSettings(db, {
  ship_from: shipFrom, gs1_company_prefix: prefix, sscc_extension_digit: ext,
  amazon_ship_from_party_id: shipFromParty, amazon_selling_party_id: sellingParty
}) {
  const put = (key, value) => db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`, [key, value]
  );
  if (shipFrom !== undefined) await put(SHIP_FROM_KEY, shipFrom || null);
  if (prefix !== undefined) await put(PREFIX_KEY, prefix || null);
  if (ext !== undefined) await put(EXTENSION_KEY, String(ext));
  if (shipFromParty !== undefined) await put(SHIP_FROM_PARTY_KEY, shipFromParty || null);
  if (sellingParty !== undefined) await put(SELLING_PARTY_KEY, sellingParty || null);
}

async function loadShipment(db, id, { lock = false } = {}) {
  const { rows: [s] } = await db.query(`SELECT * FROM amazon_shipments WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!s) throw httpError(404, 'Amazon shipment not found');
  return s;
}

function requireStatus(s, allowed, action) {
  if (!allowed.includes(s.status)) throw httpError(409, `Cannot ${action}: the shipment is ${s.status}`);
}

/** Items of the shipment's POs, with what other live (not cancelled) shipments already plan for them. */
async function shipmentItems(db, shipmentId) {
  const { rows } = await db.query(
    `SELECT i.id, i.item_seq, i.asin, i.vendor_sku, i.ordered_qty, i.ordered_unit, i.ordered_unit_size, i.accepted_qty,
            i.recipe_id, i.format, i.unit_type, r.name AS recipe_name, p.po_number,
            COALESCE((SELECT SUM(ci.quantity) FROM amazon_carton_items ci
                        JOIN amazon_cartons c ON c.id = ci.carton_id
                        JOIN amazon_shipments s ON s.id = c.amazon_shipment_id
                       WHERE ci.po_item_id = i.id AND s.id <> $1 AND s.status <> 'cancelled'), 0)::int AS in_other_shipments
       FROM amazon_shipment_pos sp
       JOIN amazon_purchase_orders p ON p.id = sp.po_id
       JOIN amazon_po_items i ON i.po_id = p.id
       LEFT JOIN recipes r ON r.id = i.recipe_id
      WHERE sp.amazon_shipment_id = $1
      ORDER BY p.po_number, length(i.item_seq), i.item_seq`, [shipmentId]
  );
  return rows;
}

/** Create a draft for POs going to the same FC. Returns the new id. */
async function createShipment(client, poNumbers, userId) {
  const wanted = [...new Set(poNumbers)];
  const { rows: pos } = await client.query(
    'SELECT id, po_number, po_state, ship_to_party_id FROM amazon_purchase_orders WHERE po_number = ANY($1)', [wanted]
  );
  const missing = wanted.filter((n) => !pos.some((p) => p.po_number === n));
  if (missing.length) throw httpError(404, `Purchase order not found: ${missing.join(', ')}`);
  const closed = pos.filter((p) => p.po_state === 'Closed').map((p) => p.po_number);
  if (closed.length) throw httpError(409, `Closed purchase orders cannot ship: ${closed.join(', ')}`);
  const fcs = [...new Set(pos.map((p) => p.ship_to_party_id))];
  if (fcs.includes(null)) throw httpError(409, 'A purchase order has no ship-to FC; sync it again from Amazon');
  if (fcs.length > 1) throw httpError(409, `All POs in one shipment must go to the same FC; these go to ${fcs.sort().join(', ')}`);

  const { ship_from: shipFrom } = await getSettings(client);
  const { rows: [s] } = await client.query(
    'INSERT INTO amazon_shipments (ship_to_party_id, ship_from, created_by) VALUES ($1,$2,$3) RETURNING id',
    [fcs[0], shipFrom, userId]
  );
  for (const p of pos) {
    await client.query('INSERT INTO amazon_shipment_pos (amazon_shipment_id, po_id) VALUES ($1,$2)', [s.id, p.id]);
  }
  return s.id;
}

/** Update header fields. Carrier, pickup and ARN arrive after Amazon confirms, so ready shipments may change too. */
async function updateHeader(client, id, fields) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['draft', 'ready'], 'edit the shipment');
  const cols = Object.keys(fields);
  if (cols.length) {
    await client.query(
      `UPDATE amazon_shipments SET ${cols.map((c, n) => `${c} = $${n + 2}`).join(', ')}, updated_at = NOW() WHERE id = $1`,
      [id, ...cols.map((c) => fields[c])]
    );
  }
  // The ERP shipment ships on the pickup date and carries the invoice number.
  if (s.shipment_id && fields.requested_pickup_date) {
    await client.query('UPDATE shipments SET shipped_at = $2, updated_at = NOW() WHERE id = $1', [s.shipment_id, fields.requested_pickup_date]);
  }
  if (s.shipment_id && fields.invoice_number !== undefined) {
    const invoice = await erpInvoiceNumber(client, { ...s, invoice_number: fields.invoice_number });
    await client.query('UPDATE shipments SET invoice_number = $2, updated_at = NOW() WHERE id = $1', [s.shipment_id, invoice]);
  }
}

/** Invoice # of the ERP stock shipment: the QuickBooks invoice # (shipment reference) when set, else AMZ-<POs>. */
async function erpInvoiceNumber(client, s) {
  if (s.invoice_number) return s.invoice_number.slice(0, 100);
  const { rows: pos } = await client.query(
    `SELECT p.po_number FROM amazon_shipment_pos sp JOIN amazon_purchase_orders p ON p.id = sp.po_id
      WHERE sp.amazon_shipment_id = $1 ORDER BY p.po_number`, [s.id]
  );
  return `AMZ-${pos.map((p) => p.po_number).join('-')}`.slice(0, 100);
}

/**
 * Net product weight of carton lines in lbs: bags x bag size from the format ('575g' -> 575 g).
 * Cartons, cases and pallets are not included (their weight is not known).
 */
function netWeightLbs(lines, itemsById) {
  let grams = 0;
  for (const l of lines) {
    const item = itemsById.get(l.po_item_id);
    if (!item?.format) continue;
    const bags = l.quantity * stockUnitsPer(item) * (item.unit_type === 'box' ? BAGS_PER_BOX : 1);
    grams += bags * parseInt(item.format, 10);
  }
  return Math.round((grams / GRAMS_PER_LB) * 100) / 100;
}

/**
 * Check a carton plan against the rules and work out lot and expiry for each line.
 * cartons: [{ carton_number, weight_kg?, ..., items: [{ po_item_id, batch_id, quantity, expiry_date? }] }]
 * Returns the cartons with items enriched (lot_number, expiry_date, expiry_source, the PO item).
 */
async function checkPlan(client, shipmentId, cartons) {
  const numbers = cartons.map((c) => c.carton_number);
  if (new Set(numbers).size !== numbers.length) throw httpError(400, 'Carton numbers must be unique');

  const items = new Map((await shipmentItems(client, shipmentId)).map((i) => [i.id, i]));
  const lines = cartons.flatMap((c) => c.items);
  const batchIds = [...new Set(lines.map((l) => l.batch_id))];
  await lockBatches(client, batchIds);
  const { rows: batchRows } = await client.query(
    `SELECT b.id, b.batch_number, b.recipe_id, b.best_before_date, r.name AS recipe_name
       FROM production_batches b JOIN recipes r ON r.id = b.recipe_id WHERE b.id = ANY($1::uuid[])`, [batchIds]
  );
  const batches = new Map(batchRows.map((b) => [b.id, b]));

  const planned = new Map(); // po_item_id -> quantity
  const need = new Map();    // batch|format -> { boxes, bags }
  for (const line of lines) {
    const item = items.get(line.po_item_id);
    if (!item) throw httpError(400, 'A carton line refers to an item that is not on this shipment\'s purchase orders');
    if (!item.recipe_id || !item.format || !item.unit_type) {
      throw httpError(409, `${itemLabel(item)} is not mapped to a product; map its SKU first`);
    }
    const batch = batches.get(line.batch_id);
    if (!batch) throw httpError(404, 'Batch not found');
    if (batch.recipe_id !== item.recipe_id) {
      throw httpError(409, `Batch ${batch.batch_number} is ${batch.recipe_name}, but ${itemLabel(item)} is ${item.recipe_name} ${item.format}`);
    }
    planned.set(item.id, (planned.get(item.id) || 0) + line.quantity);

    const key = `${batch.id}|${item.format}`;
    const n = need.get(key) || { batch, format: item.format, boxes: 0, bags: 0 };
    n[item.unit_type === 'box' ? 'boxes' : 'bags'] += line.quantity * stockUnitsPer(item);
    need.set(key, n);

    line.item = item;
    line.lot_number = batch.batch_number;
    if (line.expiry_date) {
      line.expiry_source = 'manual';
    } else {
      line.expiry_date = batch.best_before_date;
      line.expiry_source = line.expiry_date ? 'best_before' : null;
    }
  }

  for (const [id, qty] of planned) {
    const item = items.get(id);
    const left = limitOf(item) - item.in_other_shipments;
    if (qty > left) {
      throw httpError(409, `${itemLabel(item)}: ${qty} planned but only ${Math.max(0, left)} left to ship `
        + `(${item.accepted_qty != null ? 'accepted' : 'ordered'} ${limitOf(item)}${item.in_other_shipments ? `, ${item.in_other_shipments} in other shipments` : ''})`);
    }
  }

  // Boxes come from full boxes; bags from loose bags, then from opening the remaining boxes.
  for (const n of need.values()) {
    const [stock] = await shippableStock(client, n.batch.recipe_id, n.format, n.batch.id);
    const label = `Batch ${n.batch.batch_number} ${n.format}`;
    if (!stock) throw httpError(409, `${label} is not released for shipping or has no stock`);
    const bagsLeft = stock.bags_on_hand + (stock.boxes_on_hand - n.boxes) * BAGS_PER_BOX;
    if (n.boxes > stock.boxes_on_hand || n.bags > bagsLeft) {
      throw httpError(409, `${label}: needs ${n.boxes} box(es) and ${n.bags} bag(s), but only ${stock.boxes_on_hand} box(es) and ${stock.bags_on_hand} loose bag(s) are in stock`);
    }
  }
  return cartons;
}

const contentsKey = (items) => items.map((l) => `${l.po_item_id}|${l.batch_id}|${l.quantity}`).sort().join(',');

/**
 * Ready: stock is deducted (and the ASN may be fixed for a resubmit), so only weight and
 * dimensions may change; the same cartons with the same contents must come back.
 */
async function saveMeasurements(client, id, cartons) {
  const saved = await savedPlan(client, id);
  const byNumber = new Map(cartons.map((c) => [c.carton_number, c]));
  const same = saved.length === cartons.length
    && saved.every((c) => byNumber.has(c.carton_number) && contentsKey(c.items) === contentsKey(byNumber.get(c.carton_number).items));
  if (!same) {
    throw httpError(409, 'The shipment is ready: only carton weights and dimensions can change. Move it back to draft to change the contents');
  }
  for (const c of saved) {
    const n = byNumber.get(c.carton_number);
    await client.query(
      'UPDATE amazon_cartons SET weight_kg = $2, length_cm = $3, width_cm = $4, height_cm = $5 WHERE id = $1',
      [c.id, n.weight_kg ?? null, n.length_cm ?? null, n.width_cm ?? null, n.height_cm ?? null]
    );
  }
  await client.query('UPDATE amazon_shipments SET updated_at = NOW() WHERE id = $1', [id]);
}

/** Replace the carton plan of a draft; in ready, only weights and dimensions. */
async function saveCartons(client, id, cartons) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['draft', 'ready'], 'change cartons');
  if (s.status === 'ready') return saveMeasurements(client, id, cartons);
  await checkPlan(client, id, cartons);
  // A carton that was ready before keeps its SSCC (its label may already be printed).
  const { rows: issued } = await client.query(
    'SELECT carton_number, sscc FROM amazon_cartons WHERE amazon_shipment_id = $1 AND sscc IS NOT NULL', [id]
  );
  const ssccByNumber = new Map(issued.map((r) => [r.carton_number, r.sscc]));
  await client.query('DELETE FROM amazon_cartons WHERE amazon_shipment_id = $1', [id]);
  for (const c of cartons) {
    const { rows: [carton] } = await client.query(
      `INSERT INTO amazon_cartons (amazon_shipment_id, carton_number, sscc, weight_kg, length_cm, width_cm, height_cm)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [id, c.carton_number, ssccByNumber.get(c.carton_number) || null, c.weight_kg ?? null, c.length_cm ?? null, c.width_cm ?? null, c.height_cm ?? null]
    );
    for (const l of c.items) {
      await client.query(
        `INSERT INTO amazon_carton_items (carton_id, po_item_id, batch_id, quantity, lot_number, expiry_date, expiry_source)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [carton.id, l.po_item_id, l.batch_id, l.quantity, l.lot_number, l.expiry_date, l.expiry_source]
      );
    }
  }
  await client.query('UPDATE amazon_shipments SET updated_at = NOW() WHERE id = $1', [id]);
}

/** The saved plan in the shape checkPlan takes; manual expiry dates are kept, the rest recomputed. */
async function savedPlan(db, id) {
  const { rows: cartons } = await db.query('SELECT * FROM amazon_cartons WHERE amazon_shipment_id = $1 ORDER BY carton_number', [id]);
  const { rows: lines } = await db.query(
    `SELECT ci.* FROM amazon_carton_items ci JOIN amazon_cartons c ON c.id = ci.carton_id WHERE c.amazon_shipment_id = $1`, [id]
  );
  return cartons.map((c) => ({
    ...c,
    items: lines.filter((l) => l.carton_id === c.id).map((l) => ({
      id: l.id, po_item_id: l.po_item_id, batch_id: l.batch_id, quantity: l.quantity,
      expiry_date: l.expiry_source === 'manual' ? l.expiry_date : null
    }))
  }));
}

/** draft -> ready: re-check everything, then deduct stock through one ERP shipment. */
async function markReady(client, id, userId) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['draft'], 'mark the shipment ready');
  const plan = await checkPlan(client, id, await savedPlan(client, id));
  const lines = plan.flatMap((c) => c.items);
  if (!lines.length) throw httpError(409, 'Add cartons with items before marking the shipment ready');

  const noExpiry = [...new Set(lines.filter((l) => !l.expiry_date).map((l) => l.lot_number))].sort();
  if (noExpiry.length) {
    throw httpError(409, `Batch ${noExpiry.join(', ')} has no best before date: set it in Production, or type an expiry date on those carton lines`);
  }
  for (const l of lines) {
    await client.query('UPDATE amazon_carton_items SET expiry_date = $2, expiry_source = $3 WHERE id = $1', [l.id, l.expiry_date, l.expiry_source]);
  }
  // Every carton gets an SSCC once; numbers already issued are kept, never reused.
  const { rows: unlabelled } = await client.query(
    'SELECT id FROM amazon_cartons WHERE amazon_shipment_id = $1 AND sscc IS NULL ORDER BY carton_number', [id]
  );
  for (const c of unlabelled) {
    await client.query('UPDATE amazon_cartons SET sscc = $2 WHERE id = $1', [c.id, await nextSscc(client)]);
  }

  const { rows: [erp] } = await client.query(
    `INSERT INTO shipments (invoice_number, customer_name, shipped_at, source, qbo_sync_status)
     VALUES ($1, 'Amazon.ca', COALESCE($2::date, CURRENT_DATE), 'Amazon', 'NOT_REQUIRED') RETURNING id`,
    [await erpInvoiceNumber(client, s), s.requested_pickup_date]
  );

  // One ERP line per PO item and batch, in stock units, drawn from exactly that batch.
  const groups = new Map();
  for (const l of lines) {
    const key = `${l.po_item_id}|${l.batch_id}`;
    const g = groups.get(key) || { item: l.item, batch_id: l.batch_id, units: 0 };
    g.units += l.quantity * stockUnitsPer(l.item);
    groups.set(key, g);
  }
  for (const g of groups.values()) {
    const { rows: [line] } = await client.query(
      `INSERT INTO shipment_lines (shipment_id, recipe_id, format, unit_type, quantity, product_description)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [erp.id, g.item.recipe_id, g.item.format, g.item.unit_type, g.units,
        `${g.item.recipe_name} ${g.item.format} · ${itemLabel(g.item)}`.slice(0, 255)]
    );
    await allocateLine(client, line.id, { batchId: g.batch_id, userId, strict: true, method: 'manual' });
  }
  await client.query("UPDATE amazon_shipments SET status = 'ready', shipment_id = $2, updated_at = NOW() WHERE id = $1", [id, erp.id]);
}

/** Delete the ERP shipment of a ready Amazon shipment; its stock returns to the batches. */
async function releaseErpShipment(client, s) {
  if (!s.shipment_id) return;
  const { rows } = await client.query(
    `SELECT DISTINCT a.batch_id FROM shipment_allocations a JOIN shipment_lines l ON l.id = a.line_id WHERE l.shipment_id = $1`,
    [s.shipment_id]
  );
  const batchIds = rows.map((r) => r.batch_id);
  await lockBatches(client, batchIds);
  await client.query('DELETE FROM shipments WHERE id = $1', [s.shipment_id]);
  await refreshShipStatus(client, batchIds);
}

// Once Amazon has an ASN the goods are gone: the stock must not come back.
function requireNoAsn(s, action) {
  if (s.asn_transaction_id) {
    throw httpError(409, `Cannot ${action}: an ASN was already sent to Amazon, so the stock stays shipped. Fix the header or carton weights and resubmit the ASN`);
  }
}

async function backToDraft(client, id) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['ready'], 'move the shipment back to draft');
  requireNoAsn(s, 'move the shipment back to draft');
  await releaseErpShipment(client, s);
  await client.query("UPDATE amazon_shipments SET status = 'draft', shipment_id = NULL, updated_at = NOW() WHERE id = $1", [id]);
}

/** asn_rejected -> ready: fix and resubmit (as Replace); stock stays deducted. */
async function reopenRejected(client, id) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['asn_rejected'], 'reopen the shipment');
  await client.query("UPDATE amazon_shipments SET status = 'ready', updated_at = NOW() WHERE id = $1", [id]);
}

async function cancelShipment(client, id) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['draft', 'ready'], 'cancel the shipment');
  requireNoAsn(s, 'cancel the shipment');
  await releaseErpShipment(client, s);
  await client.query("UPDATE amazon_shipments SET status = 'cancelled', shipment_id = NULL, updated_at = NOW() WHERE id = $1", [id]);
}

/** The shipment with its POs, cartons, carton lines and per-PO-item remaining quantity. */
async function getShipment(db, id) {
  const s = await loadShipment(db, id);
  const { rows: pos } = await db.query(
    `SELECT p.id, p.po_number, p.po_state, p.ship_window_start, p.ship_window_end, p.cancel_deadline, p.selling_party_id
       FROM amazon_shipment_pos sp JOIN amazon_purchase_orders p ON p.id = sp.po_id
      WHERE sp.amazon_shipment_id = $1 ORDER BY p.po_number`, [id]
  );
  const { rows: cartons } = await db.query('SELECT * FROM amazon_cartons WHERE amazon_shipment_id = $1 ORDER BY carton_number', [id]);
  const { rows: lines } = await db.query(
    `SELECT ci.*, p.po_number, i.item_seq, i.asin, i.vendor_sku, i.ordered_unit
       FROM amazon_carton_items ci
       JOIN amazon_cartons c ON c.id = ci.carton_id
       JOIN amazon_po_items i ON i.id = ci.po_item_id
       JOIN amazon_purchase_orders p ON p.id = i.po_id
      WHERE c.amazon_shipment_id = $1
      ORDER BY p.po_number, length(i.item_seq), i.item_seq`, [id]
  );
  for (const c of cartons) c.items = lines.filter((l) => l.carton_id === c.id);

  const items = (await shipmentItems(db, id)).map((i) => {
    const planned = lines.filter((l) => l.po_item_id === i.id).reduce((a, l) => a + l.quantity, 0);
    return { ...i, limit: limitOf(i), planned, remaining: limitOf(i) - i.in_other_shipments - planned };
  });
  const totals = {
    cartons: cartons.length,
    weight_kg: cartons.reduce((a, c) => a + Number(c.weight_kg || 0), 0),
    quantity: lines.reduce((a, l) => a + l.quantity, 0)
  };
  const netWeight = netWeightLbs(lines, new Map(items.map((i) => [i.id, i])));
  return { ...s, pos, cartons, items, totals, net_weight_lbs_estimate: netWeight };
}

/** For each PO item: batches of its product with stock, oldest first, with the expiry they would get. */
async function batchSuggestions(db, id) {
  await loadShipment(db, id);
  const out = [];
  for (const item of await shipmentItems(db, id)) {
    const entry = { po_item_id: item.id, po_number: item.po_number, item_seq: item.item_seq, vendor_sku: item.vendor_sku, mapped: Boolean(item.recipe_id && item.format && item.unit_type), batches: [] };
    if (entry.mapped) {
      const per = stockUnitsPer(item);
      for (const b of await shippableStock(db, item.recipe_id, item.format)) {
        const units = item.unit_type === 'box' ? b.boxes_on_hand : b.bags_on_hand + b.boxes_on_hand * BAGS_PER_BOX;
        if (units < per) continue;
        entry.batches.push({
          batch_id: b.batch_id, batch_number: b.batch_number, production_date: b.production_date,
          boxes_on_hand: b.boxes_on_hand, bags_on_hand: b.bags_on_hand,
          available_qty: Math.floor(units / per), // in the PO item's ordered unit
          expiry_date: b.best_before_date
        });
      }
    }
    out.push(entry);
  }
  return out;
}

module.exports = {
  getSettings, saveSettings, createShipment, updateHeader, saveCartons, markReady, backToDraft, reopenRejected,
  cancelShipment, getShipment, batchSuggestions, loadShipment, requireStatus, netWeightLbs
};
