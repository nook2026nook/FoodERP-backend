// Ready to Ship lists a batch size only if something was packed or shipped in it.
const { api, pool, resetDb, userToken } = require('./helpers');

let admin;
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
const sizes = async () => (await api().get('/api/inventory/batches?include_empty=true').set({ Authorization: `Bearer ${admin}` })).body
  .map((r) => `${r.batch_number} ${r.format} ${r.boxes_on_hand}bx`).sort();

beforeAll(async () => { await resetDb(); admin = await userToken('Administrator'); });
afterAll(() => pool.end());

test('a size nothing was packed or shipped in is not listed, but a fully shipped one stays', async () => {
  const recipe = (await one("INSERT INTO recipes (name, total_baking_grams, wastage_percent) VALUES ('Date', 10000, 0) RETURNING id")).id;
  const batch = (await one(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status, packaged_at)
     VALUES ('1288',$1,'2026-12-14','2027-12-27',1,'Released',NOW()) RETURNING id`, [recipe])).id;
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, boxes_312g) VALUES ($1, 0, 3)', [batch]);
  expect(await sizes()).toEqual(['1288 312g 3bx']);

  // 575g packed and fully shipped: history, so the zero row stays.
  await pool.query('UPDATE batch_packaging SET boxes_575g = 2 WHERE batch_id = $1', [batch]);
  const ship = (await one("INSERT INTO shipments (invoice_number, customer_name, shipped_at, source, qbo_sync_status) VALUES ('I1','C',CURRENT_DATE,'Manual','NOT_REQUIRED') RETURNING id")).id;
  const line = (await one("INSERT INTO shipment_lines (shipment_id, recipe_id, format, unit_type, quantity, allocation_status) VALUES ($1,$2,'575g','box',2,'allocated') RETURNING id", [ship, recipe])).id;
  await pool.query("INSERT INTO shipment_allocations (line_id, batch_id, boxes, bags, method) VALUES ($1,$2,2,0,'manual')", [line, batch]);
  expect(await sizes()).toEqual(['1288 312g 3bx', '1288 575g 0bx']);
});
