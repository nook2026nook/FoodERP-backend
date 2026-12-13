// Amazon cartons from ERP stock: full cartons of 12 = boxes, partial cartons = single bags (no box opened).
const { api, pool, resetDb, userToken } = require('./helpers');
const fs = require('fs');
const path = require('path');
const { bestBeforeFor } = require('../utils/bestBefore');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let clerk;
const ids = {};

async function batch(number, recipeId, date, boxes, bags) {
  const { rows: [b] } = await pool.query(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status, packaged_at)
     VALUES ($1,$2,$3,$4,2,'Released',NOW()) RETURNING id`, [number, recipeId, date, bestBeforeFor(date)]
  );
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, bags_575g) VALUES ($1,$2,$3)', [b.id, boxes, bags]);
  return b.id;
}
async function po(number, sku, eaches) {
  const { rows: [p] } = await pool.query(
    "INSERT INTO amazon_purchase_orders (po_number, po_state, ship_to_party_id, raw) VALUES ($1,'Acknowledged','YYZ4','{}') RETURNING id", [number]
  );
  const { rows: [m] } = await pool.query('SELECT recipe_id, format FROM amazon_item_map WHERE vendor_sku = $1', [sku]);
  const { rows: [i] } = await pool.query(
    `INSERT INTO amazon_po_items (po_id, item_seq, vendor_sku, ordered_qty, ordered_unit, ordered_unit_size, recipe_id, format, raw)
     VALUES ($1,'1',$2,$3,'Eaches',1,$4,$5,'{}') RETURNING id`, [p.id, sku, eaches, m.recipe_id, m.format]
  );
  return i.id;
}
const stock = async (batchId) => {
  const { rows: [r] } = await pool.query("SELECT boxes_on_hand, bags_on_hand, shipped_boxes, shipped_bags FROM batch_finished_stock WHERE batch_id = $1 AND format = '575g'", [batchId]);
  return { boxes: Number(r.boxes_on_hand), bags: Number(r.bags_on_hand), shipped_boxes: Number(r.shipped_boxes), shipped_bags: Number(r.shipped_bags) };
};
const openedBoxes = async () => (await pool.query('SELECT COUNT(*)::int AS n FROM inventory_adjustments')).rows[0].n;
const create = async (poNumber) => (await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: [poNumber] })).body.id;
const post = (id, path) => api().post(`/api/amazon/shipments/${id}/${path}`).set(auth(clerk)).send({});
const cartons = (id, list) => api().put(`/api/amazon/shipments/${id}/cartons`).set(auth(clerk)).send({ cartons: list });
// Carton -> "BATCH:unit:qty" per line.
const packed = (s) => s.cartons.map((c) => c.items.map((l) => `${l.lot_number}:${l.stock_unit}:${l.stock_qty}`).join('+'));

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  const recipe = async (name) => (await pool.query('INSERT INTO recipes (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  ids.honey = await recipe('Honey Almond');
  ids.cocoa = await recipe('Cocoa');
  ids.a = await batch('A-0901', ids.honey, '2026-09-01', 3, 10); // oldest: 3 boxes, 10 single bags
  ids.b = await batch('B-1001', ids.honey, '2026-10-01', 4, 20);
  ids.c = await batch('C-0901', ids.cocoa, '2026-09-01', 2, 3);
  for (const [sku, recipeId, perCase] of [['AMZB04', ids.honey, 12], ['AMZC05', ids.cocoa, 12], ['AMZB06', ids.honey, 6]]) {
    // unit_type is no longer needed: the SKU maps to recipe + format only.
    const res = await api().put('/api/amazon/item-map').set(auth(admin)).send({ vendor_sku: sku, recipe_id: recipeId, format: '575g', units_per_case: perCase });
    expect(res.status).toBe(200);
  }
  ids.i48 = await po('PO48', 'AMZB04', 48);
  ids.i6 = await po('PO06', 'AMZB04', 6);
  ids.i30 = await po('PO30', 'AMZB04', 30);
  ids.i29 = await po('PO29', 'AMZC05', 29);
  ids.i12by6 = await po('PO12', 'AMZB06', 12);
});

afterAll(async () => { await pool.end(); });

test('48 bags -> 4 full cartons, 1 box each, oldest batch first', async () => {
  ids.ship48 = await create('PO48');
  const res = await post(ids.ship48, 'auto-pack');
  expect(res.status).toBe(200);
  expect(packed(res.body)).toEqual(['A-0901:box:1', 'A-0901:box:1', 'A-0901:box:1', 'B-1001:box:1']);
  expect(res.body.cartons.map((c) => c.items[0].quantity)).toEqual([12, 12, 12, 12]);
  expect(res.body.auto_pack.notes).toEqual([]);
});

test('6 bags -> one carton of 6 single bags', async () => {
  const res = await post(await create('PO06'), 'auto-pack');
  expect(packed(res.body)).toEqual(['A-0901:bag:6']);
  expect(res.body.cartons[0].items[0].quantity).toBe(6);
});

test('30 bags -> 2 boxes + 6 single bags; ready deducts exactly that and back to draft returns it', async () => {
  ids.ship30 = await create('PO30');
  const res = await post(ids.ship30, 'auto-pack');
  expect(packed(res.body)).toEqual(['A-0901:box:1', 'A-0901:box:1', 'A-0901:bag:6']);

  // Batch suggestions give boxes and single bags per batch.
  const sug = await api().get(`/api/amazon/shipments/${ids.ship30}/batch-suggestions`).set(auth(clerk));
  expect(sug.body[0].batches.map((b) => [b.batch_number, b.boxes_on_hand, b.bags_on_hand])).toEqual([['A-0901', 3, 10], ['B-1001', 4, 20]]);

  await api().put(`/api/amazon/settings`).set(auth(admin)).send({ gs1_company_prefix: '0614141' });
  const ready = await post(ids.ship30, 'ready');
  expect(ready.status).toBe(200);
  expect(await stock(ids.a)).toEqual({ boxes: 1, bags: 4, shipped_boxes: 2, shipped_bags: 6 });
  expect(await openedBoxes()).toBe(0);

  // The Shipping page lists the same boxes and bags as finished stock deducted.
  const list = await api().get('/api/shipments').set(auth(clerk));
  const erp = list.body.find((s) => s.id === ready.body.shipment_id);
  expect(erp.lines.map((l) => [l.unit_type, l.quantity, l.allocations.map((a) => [a.batch_number, a.boxes, a.bags])]).sort())
    .toEqual([['bag', 6, [['A-0901', 0, 6]]], ['box', 2, [['A-0901', 2, 0]]]]);
  const inv = await api().get(`/api/inventory/batches?recipe_id=${ids.honey}&format=575g`).set(auth(clerk));
  expect(inv.body.find((b) => b.batch_number === 'A-0901')).toMatchObject({ boxes_on_hand: 1, bags_on_hand: 4 });

  expect((await post(ids.ship30, 'draft')).status).toBe(200);
  expect(await stock(ids.a)).toEqual({ boxes: 3, bags: 10, shipped_boxes: 0, shipped_bags: 0 });
  expect((await post(ids.ship30, 'cancel')).status).toBe(200);
});

test('not enough single bags: the partial carton is left with a warning, no box is opened', async () => {
  // Cocoa 29 bags = 2 full cartons (C-0901 has 2 boxes) + 5 bags, but only 3 single bags exist.
  ids.ship29 = await create('PO29');
  const res = await post(ids.ship29, 'auto-pack');
  expect(res.status).toBe(200);
  expect(packed(res.body)).toEqual(['C-0901:box:1', 'C-0901:box:1']);
  expect(res.body.auto_pack.notes).toEqual([
    'PO PO29 item 1 (AMZC05): the partial carton of 5 was not packed: only 3 single bag(s) in stock and boxes are not opened. Open a box in Ready to Ship, or pack it by hand'
  ]);
  expect(await openedBoxes()).toBe(0);

  // Typed by hand: 5 single bags from a batch with 3 is refused, not filled by opening a box.
  const plan = res.body.cartons.map((c) => ({ carton_number: c.carton_number, items: c.items.map((l) => ({ po_item_id: l.po_item_id, batch_id: l.batch_id, quantity: l.quantity })) }));
  plan.push({ carton_number: 3, items: [{ po_item_id: ids.i29, batch_id: ids.c, quantity: 5 }] });
  const manual = await cartons(ids.ship29, plan);
  expect(manual.status).toBe(409);
  expect(manual.body.error).toMatch(/Batch C-0901 575g: needs 2 box\(es\) and 5 single bag\(s\), but only 2 box\(es\) and 3 single bag\(s\) are in stock\. Boxes are not opened for Amazon/);
  expect(await openedBoxes()).toBe(0);
});

test('a line\'s stock unit must match its quantity; boxes only for SKUs that pack 12', async () => {
  const id = await create('PO12');
  const line = (extra) => [{ carton_number: 1, items: [{ po_item_id: ids.i12by6, batch_id: ids.b, quantity: 6, ...extra }] }];
  let res = await cartons(id, line({ stock_unit: 'box', stock_qty: 1 }));
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/packs 6 per carton, but an ERP box holds 12 bags: use single bags/);
  res = await cartons(id, line({ stock_unit: 'bag', stock_qty: 5 }));
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/6 ordered = 6 bag\(s\), which is not 5 single bag\(s\)/);
  res = await cartons(id, line({}));
  expect(packed(res.body)).toEqual(['B-1001:bag:6']);
  // A SKU of 6 per carton fills full cartons from single bags too.
  res = await post(id, 'auto-pack');
  expect(packed(res.body)).toEqual(['A-0901:bag:6', 'A-0901:bag:4+B-1001:bag:2']);

  // 12 bags on a 12-per-case SKU: a box by default, or 12 single bags when asked.
  expect((await post(ids.ship48, 'cancel')).status).toBe(200);
  const id48 = await create('PO48');
  res = await cartons(id48, [{ carton_number: 1, items: [{ po_item_id: ids.i48, batch_id: ids.b, quantity: 12, stock_unit: 'box', stock_qty: 2 }] }]);
  expect(res.body.error).toMatch(/12 ordered = 12 bag\(s\), which is not 2 box\(es\) of 12/);
  res = await cartons(id48, [{ carton_number: 1, items: [{ po_item_id: ids.i48, batch_id: ids.b, quantity: 12, stock_unit: 'bag' }] }]);
  expect(packed(res.body)).toEqual(['B-1001:bag:12']);
});

test('FC transit days: the migration seeds the defaults only when none are set', async () => {
  const sql = fs.readFileSync(path.join(__dirname, '../db/migrations/019_amazon_boxes_and_bags.sql'), 'utf8');
  const seed = sql.slice(sql.indexOf('INSERT INTO amazon_fc_transit_days'));
  await pool.query('DELETE FROM amazon_fc_transit_days');
  await pool.query(seed);
  const { rows } = await pool.query('SELECT fc_code, days FROM amazon_fc_transit_days ORDER BY fc_code');
  expect(Object.fromEntries(rows.map((r) => [r.fc_code, r.days]))).toEqual({
    XYY4: 3, YEG2: 10, YHM1: 3, YOW3: 3, YVR2: 10, YXU1: 3, YYC4: 10, YYZ4: 3, YYZ7: 3
  });
  // Something set already: nothing is added or changed.
  await pool.query("DELETE FROM amazon_fc_transit_days WHERE fc_code <> 'YYZ4'");
  await pool.query("UPDATE amazon_fc_transit_days SET days = 5");
  await pool.query(seed);
  expect((await pool.query('SELECT fc_code, days FROM amazon_fc_transit_days')).rows).toEqual([{ fc_code: 'YYZ4', days: 5 }]);
});
