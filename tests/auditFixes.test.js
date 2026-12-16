// Regressions for the 2026-12 audit: expired stock, lot balances, double submits, stale accounts, bad input.
const { api, pool, resetDb, userToken } = require('./helpers');

let admin, supplier, item, recipe;
const auth = (t = admin) => ({ Authorization: `Bearer ${t}` });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

const receive = (lot, extra = {}) => api().post('/api/lots/receive').set(auth()).send({
  supplier_id: supplier, items: [{ item_id: item, lot_number: lot, packs_received: 1, ...extra }]
});

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  supplier = (await one("INSERT INTO suppliers (name) VALUES ('S') RETURNING id")).id;
  item = (await one("INSERT INTO master_items (name, category, unit_type, unit_pack_size, cost_per_pack) VALUES ('Oats','Baking','kg',25,10) RETURNING id")).id;
  recipe = (await one("INSERT INTO recipes (name, total_baking_grams, wastage_percent) VALUES ('R', 10000, 0) RETURNING id")).id;
});
afterAll(() => pool.end());

test('the same receipt twice in a row is refused, and a future received date is refused', async () => {
  expect((await receive('L1')).status).toBe(201);
  expect((await receive('L1')).status).toBe(409);
  const future = await api().post('/api/lots/receive').set(auth()).send({
    supplier_id: supplier, received_at: '2099-01-01', items: [{ item_id: item, lot_number: 'L2', packs_received: 1 }]
  });
  expect(future.status).toBe(400);
});

test('a lot balance cannot be raised past what production has not used', async () => {
  const lot = (await receive('L3')).body.lots[0].id;
  const batch = (await one("INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status) VALUES ('B1',$1,'2026-01-01','2027-01-27',1,'Released') RETURNING id", [recipe])).id;
  await pool.query("INSERT INTO batch_lot_allocations (batch_id, lot_id, item_id, stage, quantity) VALUES ($1,$2,$3,'baking',10)", [batch, lot, item]);
  await pool.query('UPDATE warehouse_lots SET remaining_quantity = 5 WHERE id = $1', [lot]);
  const put = (q) => api().put(`/api/lots/${lot}`).set(auth()).send({ remaining_quantity: q });
  expect((await put(20)).status).toBe(400);
  expect((await put(15)).status).toBe(200);
});

test('an expired lot cannot be used and past best-before stock cannot be dispatched', async () => {
  const lot = (await receive('OLD', { expiry_date: '2020-01-01' })).body.lots[0].id;
  const batch = (await one("INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status) VALUES ('B2',$1,'2026-01-01','2027-01-27',1,'Released') RETURNING id", [recipe])).id;
  const { deductStage } = require('../utils/stock');
  await expect(deductStage(pool, batch, 'baking', [{ item_id: item, item_name: 'Oats', unit_type: 'kg', required: 1 }],
    [{ item_id: item, lot_id: lot, quantity: 1 }])).rejects.toMatchObject({ status: 409 });

  const { shippableStock } = require('../utils/finishedStock');
  await pool.query("INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status) VALUES ('B3',$1,'2019-01-01','2020-01-27',1,'Released')", [recipe]);
  await pool.query("INSERT INTO batch_packaging (batch_id, boxes_575g) SELECT id, 2 FROM production_batches WHERE batch_number = 'B3'");
  const offered = async (shipDate) => (await shippableStock(pool, recipe, '575g', null, shipDate)).some((s) => s.batch_number === 'B3');
  expect(await offered('2019-06-01')).toBe(true); // dispatched while still in date
  expect(await offered()).toBe(false);
});

test('an identical dispatch sent twice is refused', async () => {
  const s = await one("INSERT INTO shipments (invoice_number, customer_name, shipped_at, source, qbo_sync_status) VALUES ('INV-1','C',CURRENT_DATE,'Manual','NOT_REQUIRED') RETURNING id");
  await pool.query("INSERT INTO shipment_lines (shipment_id, recipe_id, format, unit_type, quantity, allocation_status) VALUES ($1,$2,'575g','box',1,'unallocated')", [s.id, recipe]);
  const res = await api().post('/api/shipments').set(auth()).send({
    invoice_number: 'INV-1', customer_name: 'C', lines: [{ recipe_id: recipe, format: '575g', unit_type: 'box', quantity: 1 }]
  });
  expect(res.status).toBe(409);
});

test('a disabled or re-roled account loses access immediately', async () => {
  const token = await userToken('Shipping Clerk');
  expect((await api().get('/api/shipments').set(auth(token))).status).toBe(200);
  await pool.query("UPDATE users SET role = 'Custom Staff' WHERE role = 'Shipping Clerk'");
  expect((await api().get('/api/shipments').set(auth(token))).status).toBe(403);
  await pool.query("UPDATE users SET active = false WHERE role = 'Custom Staff'");
  expect((await api().get('/api/shipments').set(auth(token))).status).toBe(401);
});

test('bad ids, dates and numbers are 400, not 500', async () => {
  expect((await api().delete('/api/suppliers/nope').set(auth())).status).toBe(400);
  expect((await receive('BAD', { expiry_date: '2027-02-30' })).status).toBe(400);
  expect((await api().post('/api/lots/receive').set(auth()).set('Content-Type', 'application/json').send('{bad')).status).toBe(400);
});
