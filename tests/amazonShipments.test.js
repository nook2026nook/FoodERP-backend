// Amazon shipments: cartons, lot and expiry, stock deduction and reversal.
const { api, pool, resetDb, userToken } = require('./helpers');
const { isValidSscc } = require('../utils/sscc');
const { bestBeforeFor } = require('../utils/bestBefore');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let clerk; let guest;
const ids = {};

async function packedBatch(number, recipeId, date, status, boxes, bags) {
  const { rows } = await pool.query(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status, packaged_at)
     VALUES ($1,$2,$3,$4,2,$5,NOW()) RETURNING id`, [number, recipeId, date, bestBeforeFor(date), status]
  );
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, bags_575g) VALUES ($1,$2,$3)', [rows[0].id, boxes, bags]);
  return rows[0].id;
}

async function stock(batchId) {
  const { rows } = await pool.query(
    "SELECT boxes_on_hand, bags_on_hand FROM batch_finished_stock WHERE batch_id = $1 AND format = '575g'", [batchId]
  );
  return { boxes: Number(rows[0].boxes_on_hand), bags: Number(rows[0].bags_on_hand) };
}

async function po(number, fc, items) {
  const { rows: [p] } = await pool.query(
    "INSERT INTO amazon_purchase_orders (po_number, po_state, ship_to_party_id, raw) VALUES ($1,'Acknowledged',$2,'{}') RETURNING id", [number, fc]
  );
  const out = {};
  for (const [seq, sku, qty, unit, accepted] of items) {
    const { rows: [m] } = await pool.query('SELECT recipe_id, format, unit_type FROM amazon_item_map WHERE vendor_sku = $1', [sku]);
    const { rows: [i] } = await pool.query(
      `INSERT INTO amazon_po_items (po_id, item_seq, vendor_sku, ordered_qty, ordered_unit, ordered_unit_size, accepted_qty, recipe_id, format, unit_type, raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}') RETURNING id`,
      [p.id, seq, sku, qty, unit, unit === 'Cases' ? 12 : 1, accepted ?? null, m?.recipe_id || null, m?.format || null, m?.unit_type || null]
    );
    out[seq] = i.id;
  }
  return out;
}

const create = (token, poNumbers) => api().post('/api/amazon/shipments').set(auth(token)).send({ po_numbers: poNumbers });
const cartons = (id, list) => api().put(`/api/amazon/shipments/${id}/cartons`).set(auth(clerk)).send({ cartons: list });
const move = (id, action) => api().post(`/api/amazon/shipments/${id}/${action}`).set(auth(clerk)).send({});
const line = (poItemId, batchId, quantity, extra = {}) => ({ po_item_id: poItemId, batch_id: batchId, quantity, ...extra });

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  guest = await userToken('View-Only Guest');
  ids.honey = (await pool.query("INSERT INTO recipes (name) VALUES ('Honey Almond') RETURNING id")).rows[0].id;
  ids.cocoa = (await pool.query("INSERT INTO recipes (name) VALUES ('Cocoa') RETURNING id")).rows[0].id;
  ids.a1 = await packedBatch('B-A1', ids.honey, '2026-09-01', 'Released', 5, 12);
  ids.a2 = await packedBatch('B-A2', ids.honey, '2026-10-01', 'Released', 10, 0);
  ids.hold = await packedBatch('B-HOLD', ids.honey, '2026-08-01', 'Quality Hold', 10, 0);
  ids.c1 = await packedBatch('B-C1', ids.cocoa, '2026-09-15', 'Released', 5, 0);
  await pool.query(
    `INSERT INTO amazon_item_map (vendor_sku, recipe_id, format, unit_type) VALUES
       ('SKU-HA', $1, '575g', 'box'), ('SKU-BAG', $1, '575g', 'bag')`, [ids.honey]
  );
  ids.po1 = await po('PO1', 'YYZ4', [['1', 'SKU-HA', 4, 'Cases'], ['2', 'SKU-BAG', 10, 'Eaches'], ['3', 'SKU-X', 2, 'Cases']]);
  ids.po2 = await po('PO2', 'YYZ4', [['1', 'SKU-HA', 3, 'Cases', 2]]); // Amazon accepted 2 of 3
  ids.po3 = await po('PO3', 'YVR2', [['1', 'SKU-HA', 1, 'Cases']]);
});

afterAll(async () => { await pool.end(); });

test('a shipment takes POs for one FC only', async () => {
  expect((await create(guest, ['PO1'])).status).toBe(403);
  const mixed = await create(clerk, ['PO1', 'PO3']);
  expect(mixed.status).toBe(409);
  expect(mixed.body.error).toMatch(/same FC.*YVR2, YYZ4/);
  expect((await create(clerk, ['NOPE'])).status).toBe(404);

  const res = await create(clerk, ['PO1', 'PO2']);
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ status: 'draft', ship_to_party_id: 'YYZ4', pos: [{ po_number: 'PO1' }, { po_number: 'PO2' }] });
  expect(res.body.items.find((i) => i.id === ids.po2['1'])).toMatchObject({ limit: 2, remaining: 2 });
  ids.ship = res.body.id;
});

test('unmapped PO items cannot be packed', async () => {
  const res = await cartons(ids.ship, [{ carton_number: 1, items: [line(ids.po1['3'], ids.a1, 1)] }]);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/PO PO1 item 3 \(SKU-X\) is not mapped/);
});

test('the batch must be the PO item\'s product, released and in stock', async () => {
  let res = await cartons(ids.ship, [{ carton_number: 1, items: [line(ids.po1['1'], ids.c1, 1)] }]);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/Batch B-C1 is Cocoa, but PO PO1 item 1 \(SKU-HA\) is Honey Almond 575g/);

  res = await cartons(ids.ship, [{ carton_number: 1, items: [line(ids.po1['1'], ids.hold, 1)] }]);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/B-HOLD 575g is not released/);

  // B-A1 has 5 boxes; two PO items together want 6.
  res = await cartons(ids.ship, [{ carton_number: 1, items: [line(ids.po1['1'], ids.a1, 4), line(ids.po2['1'], ids.a1, 2)] }]);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/B-A1 575g: needs 6 box\(es\) and 0 single bag\(s\), but only 5 box\(es\) and 12 single bag\(s\)/);
});

test('quantity per PO item cannot exceed ordered, or accepted once set, across cartons', async () => {
  let res = await cartons(ids.ship, [
    { carton_number: 1, items: [line(ids.po1['1'], ids.a1, 3)] },
    { carton_number: 2, items: [line(ids.po1['1'], ids.a2, 2)] }
  ]);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/PO PO1 item 1 \(SKU-HA\): 5 planned but only 4 left to ship \(ordered 4\)/);

  res = await cartons(ids.ship, [{ carton_number: 1, items: [line(ids.po2['1'], ids.a2, 3)] }]);
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/only 2 left to ship \(accepted 2\)/);

  res = await cartons(ids.ship, [{ carton_number: 1, items: [] }, { carton_number: 1, items: [] }]);
  expect(res.status).toBe(400);
});

test('batch suggestions list matching released batches oldest first, with the batch best before date as expiry', async () => {
  expect((await api().put('/api/amazon/settings').set(auth(clerk)).send({ ship_from: 'Plant' })).status).toBe(403);
  const settings = await api().get('/api/amazon/settings').set(auth(admin));
  expect(settings.body).not.toHaveProperty('default_shelf_life_days');
  expect(settings.body).not.toHaveProperty('recipes');

  const res = await api().get(`/api/amazon/shipments/${ids.ship}/batch-suggestions`).set(auth(clerk));
  expect(res.status).toBe(200);
  const boxes = res.body.find((s) => s.po_item_id === ids.po1['1']);
  expect(boxes.batches.map((b) => [b.batch_number, b.available_qty, b.expiry_date])).toEqual([
    ['B-A1', 6, '2027-09-27'], ['B-A2', 10, '2027-10-27'] // cases of 12: 5 boxes + 12 single bags = 6
  ]);
  const bags = res.body.find((s) => s.po_item_id === ids.po1['2']);
  expect(bags.batches[0]).toMatchObject({ batch_number: 'B-A1', available_qty: 72, boxes_on_hand: 5, bags_on_hand: 12 });
  expect(res.body.find((s) => s.po_item_id === ids.po1['3'])).toMatchObject({ mapped: false, batches: [] });
});

test('expiry: the batch best before date, or typed per line; a batch without one blocks ready', async () => {
  let res = await cartons(ids.ship, [
    { carton_number: 1, weight_kg: 8.5, items: [line(ids.po1['1'], ids.a1, 3), line(ids.po1['2'], ids.a1, 10, { expiry_date: '2027-03-31' })] },
    { carton_number: 2, weight_kg: 4, items: [line(ids.po2['1'], ids.a2, 2)] }
  ]);
  expect(res.status).toBe(200);
  const lines = res.body.cartons.flatMap((c) => c.items);
  expect(lines.map((l) => [l.lot_number, l.expiry_date, l.expiry_source])).toEqual([
    ['B-A1', '2027-09-27', 'best_before'], ['B-A1', '2027-03-31', 'manual'], ['B-A2', '2027-10-27', 'best_before']
  ]);
  expect(res.body.totals).toEqual({ cartons: 2, weight_kg: 12.5, quantity: 15 });
  // The audit entry (carton arrays as JSON) is written and the plan is committed.
  const { rows: [audit] } = await pool.query("SELECT after_state FROM audit_log WHERE action = 'UPDATE_CARTONS' ORDER BY created_at DESC LIMIT 1");
  expect(audit.after_state).toHaveLength(2);
  expect(res.body.items.find((i) => i.id === ids.po1['1'])).toMatchObject({ planned: 3, remaining: 1 });

  // Net product weight: (3 cases x 12 + 10 + 2 cases x 12) bags x 575 g = 40 250 g = 88.74 lb.
  expect(res.body.net_weight_lbs_estimate).toBe(88.74);

  await pool.query('UPDATE production_batches SET best_before_date = NULL WHERE id = $1', [ids.a2]);
  res = await move(ids.ship, 'ready');
  expect(res.status).toBe(409);
  expect(res.body.error).toBe('Batch B-A2 has no best before date: set it in Production, or type an expiry date on those carton lines');
  expect(await stock(ids.a1)).toEqual({ boxes: 5, bags: 12 });
  await pool.query("UPDATE production_batches SET best_before_date = '2027-10-27' WHERE id = $1", [ids.a2]);
});

test('labels need a ready shipment; ready needs a GS1 company prefix', async () => {
  let res = await api().get(`/api/amazon/shipments/${ids.ship}/labels`).set(auth(clerk));
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/once the shipment is ready; it is draft/);

  res = await move(ids.ship, 'ready');
  expect(res.status).toBe(409);
  expect(res.body.error).toBe('Set the GS1 company prefix in Amazon settings');

  expect((await api().put('/api/amazon/settings').set(auth(admin)).send({ gs1_company_prefix: '12AB567' })).status).toBe(400);
  expect((await api().put('/api/amazon/settings').set(auth(admin)).send({ gs1_company_prefix: '123456' })).status).toBe(400);
  expect((await api().put('/api/amazon/settings').set(auth(admin)).send({ sscc_extension_digit: 10 })).status).toBe(400);
  res = await api().put('/api/amazon/settings').set(auth(admin)).send({ gs1_company_prefix: '0614141', sscc_extension_digit: 1 });
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ gs1_company_prefix: '0614141', sscc_extension_digit: 1 });
});

test('ready deducts stock through one Amazon ERP shipment that recall sees', async () => {
  await api().put(`/api/amazon/shipments/${ids.ship}`).set(auth(clerk)).send({ requested_pickup_date: '2027-01-20', carrier: 'UPS', mode: 'SP' });
  const res = await move(ids.ship, 'ready');
  expect(res.status).toBe(200);
  expect(res.body.status).toBe('ready');
  // Every carton gets a valid SSCC: extension 1 + prefix 0614141 + serial + check digit.
  ids.ssccs = res.body.cartons.map((c) => c.sscc);
  expect(ids.ssccs).toHaveLength(2);
  for (const sscc of ids.ssccs) {
    expect(sscc).toMatch(/^10614141\d{10}$/);
    expect(isValidSscc(sscc)).toBe(true);
  }
  expect(new Set(ids.ssccs).size).toBe(2);

  const labels = await api().get(`/api/amazon/shipments/${ids.ship}/labels`).set(auth(clerk));
  expect(labels.status).toBe(200);
  expect(labels.headers['content-type']).toMatch(/text\/html/);
  for (const sscc of ids.ssccs) expect(labels.text).toContain(`(00) ${sscc}`);
  expect(labels.text).toContain('@page { size: 101.6mm 152.4mm');
  expect(labels.text.match(/<section class="label">/g)).toHaveLength(2);
  expect(labels.text).toContain('1 of 2');
  expect(labels.text).toContain('B-A1');
  expect(labels.text).toContain('2027-03-31');
  expect(labels.text).toContain('<svg');
  expect((await api().get(`/api/amazon/shipments/${ids.ship}/labels`).set(auth(guest))).status).toBe(403);
  expect(res.body.cartons.flatMap((c) => c.items).map((l) => [l.expiry_date, l.expiry_source])).toEqual([
    ['2027-09-27', 'best_before'], ['2027-03-31', 'manual'], ['2027-10-27', 'best_before']
  ]);

  const { rows: [erp] } = await pool.query('SELECT * FROM shipments WHERE id = $1', [res.body.shipment_id]);
  expect(erp).toMatchObject({ source: 'Amazon', customer_name: 'Amazon.ca', invoice_number: 'AMZ-PO1-PO2', qbo_sync_status: 'NOT_REQUIRED', shipped_at: '2027-01-20' });
  // B-A1: 3 cases = 3 full boxes, and 10 single bags (no box opened).
  expect(await stock(ids.a1)).toEqual({ boxes: 2, bags: 2 });
  const { rows: erpLines } = await pool.query(
    `SELECT l.unit_type, l.quantity, a.boxes, a.bags FROM shipment_lines l JOIN shipment_allocations a ON a.line_id = l.id
      WHERE l.shipment_id = $1 ORDER BY l.unit_type, l.quantity`, [res.body.shipment_id]
  );
  expect(erpLines).toEqual([
    { unit_type: 'bag', quantity: 10, boxes: 0, bags: 10 },
    { unit_type: 'box', quantity: 2, boxes: 2, bags: 0 },
    { unit_type: 'box', quantity: 3, boxes: 3, bags: 0 }
  ]);
  expect((await pool.query("SELECT COUNT(*)::int AS n FROM inventory_adjustments WHERE reason = 'auto_open_for_shipment'")).rows[0].n).toBe(0);
  expect(await stock(ids.a2)).toEqual({ boxes: 8, bags: 0 });

  const recall = await api().get('/api/recall/batch/B-A1').set(auth(clerk));
  expect(recall.status).toBe(200);
  expect(recall.body.summary.customers).toContain('Amazon.ca');
  expect(recall.body.shipments.every((s) => s.source === 'Amazon' && s.invoice_number === 'AMZ-PO1-PO2')).toBe(true);

  // The plan is frozen while ready, and the generic shipment routes cannot undo it.
  expect((await cartons(ids.ship, [])).status).toBe(409);
  const del = await api().delete(`/api/shipments/${erp.id}`).set(auth(clerk));
  expect(del.status).toBe(409);
  expect(del.body.error).toMatch(/Amazon screen/);
  // Pickup date moves the ERP ship date; the QuickBooks invoice # (shipment reference) becomes its invoice #.
  const header = await api().put(`/api/amazon/shipments/${ids.ship}`).set(auth(clerk))
    .send({ requested_pickup_date: '2027-01-21', arn: 'ARN123', invoice_number: '1529', estimated_weight_lbs: 95.5 });
  expect(header.body).toMatchObject({ invoice_number: '1529', estimated_weight_lbs: '95.50' });
  expect((await pool.query('SELECT shipped_at, invoice_number FROM shipments WHERE id = $1', [erp.id])).rows[0])
    .toEqual({ shipped_at: '2027-01-21', invoice_number: '1529' });
  await api().put(`/api/amazon/shipments/${ids.ship}`).set(auth(clerk)).send({ invoice_number: null });
  expect((await pool.query('SELECT invoice_number FROM shipments WHERE id = $1', [erp.id])).rows[0].invoice_number).toBe('AMZ-PO1-PO2');
});

test('back to draft and cancel return the stock', async () => {
  let res = await move(ids.ship, 'draft');
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ status: 'draft', shipment_id: null });
  // Boxes and single bags return as they were taken.
  expect(await stock(ids.a1)).toEqual({ boxes: 5, bags: 12 });
  expect(await stock(ids.a2)).toEqual({ boxes: 10, bags: 0 });
  expect((await pool.query("SELECT COUNT(*)::int AS n FROM shipments WHERE source = 'Amazon'")).rows[0].n).toBe(0);
  // Back in draft the cartons keep their SSCCs, also when the plan is saved again.
  expect(res.body.cartons.map((c) => c.sscc)).toEqual(ids.ssccs);
  const plan = res.body.cartons.map((c) => ({
    carton_number: c.carton_number,
    items: c.items.map((l) => ({ po_item_id: l.po_item_id, batch_id: l.batch_id, quantity: l.quantity, ...(l.expiry_source === 'manual' ? { expiry_date: l.expiry_date } : {}) }))
  }));
  res = await cartons(ids.ship, plan);
  expect(res.status).toBe(200);
  expect(res.body.cartons.map((c) => c.sscc)).toEqual(ids.ssccs);

  res = await move(ids.ship, 'ready');
  expect(res.status).toBe(200);
  expect(res.body.cartons.map((c) => c.sscc)).toEqual(ids.ssccs);
  res = await move(ids.ship, 'cancel');
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ status: 'cancelled', shipment_id: null });
  expect(await stock(ids.a1)).toEqual({ boxes: 5, bags: 12 });
  expect(await stock(ids.a2)).toEqual({ boxes: 10, bags: 0 });
  expect((await move(ids.ship, 'ready')).status).toBe(409);

  // A cancelled shipment no longer holds PO quantity.
  const again = await create(clerk, ['PO2']);
  expect(again.body.items[0]).toMatchObject({ limit: 2, remaining: 2 });
  const list = await api().get('/api/amazon/shipments').set(auth(clerk));
  expect(list.body.map((s) => [s.status, s.po_numbers])).toEqual([['draft', ['PO2']], ['cancelled', ['PO1', 'PO2']]]);
  expect((await api().get(`/api/amazon/shipments/${ids.ship}/labels`).set(auth(clerk))).status).toBe(409);

  // SSCCs never repeat, not even after the first shipment was cancelled.
  ids.second = again.body.id;
  expect((await cartons(ids.second, [{ carton_number: 1, items: [line(ids.po2['1'], ids.a2, 2)] }])).status).toBe(200);
  await api().put(`/api/amazon/shipments/${ids.second}`).set(auth(clerk)).send({ invoice_number: '1530' });
  res = await move(ids.second, 'ready');
  expect(res.status).toBe(200);
  expect((await pool.query('SELECT invoice_number FROM shipments WHERE id = $1', [res.body.shipment_id])).rows[0].invoice_number).toBe('1530');
  const [sscc] = res.body.cartons.map((c) => c.sscc);
  expect(isValidSscc(sscc)).toBe(true);
  expect(ids.ssccs).not.toContain(sscc);
  const { rows: [{ n }] } = await pool.query('SELECT COUNT(DISTINCT sscc)::int AS n FROM amazon_cartons WHERE sscc IS NOT NULL');
  expect(n).toBe(3);
});
