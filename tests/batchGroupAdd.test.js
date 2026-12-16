// A new entry under a batch number already in use must add flavors, never delete the ones it does not list.
const { api, pool, resetDb, userToken } = require('./helpers');

let admin;
const auth = () => ({ Authorization: `Bearer ${admin}` });
const one = async (sql, params) => (await pool.query(sql, params)).rows[0];

beforeAll(async () => { await resetDb(); admin = await userToken('Administrator'); });
afterAll(() => pool.end());

test('a new entry under an existing batch number adds a flavor and removes nothing', async () => {
  const cocoa = (await one("INSERT INTO recipes (name, total_baking_grams, wastage_percent) VALUES ('Cocoa', 10000, 0) RETURNING id")).id;
  const item = (await one("INSERT INTO master_items (name, category, unit_type, unit_pack_size, cost_per_pack) VALUES ('Oats','Baking','kg',25,10) RETURNING id")).id;
  const lot = (await one("INSERT INTO warehouse_lots (lot_number, item_id, packs_received, total_quantity, remaining_quantity) VALUES ('BK',$1,1,25,25) RETURNING id", [item])).id;
  const recipe = (await one("INSERT INTO recipes (name, total_baking_grams, wastage_percent) VALUES ('Honey', 10000, 0) RETURNING id")).id;
  for (const id of [recipe, cocoa]) await pool.query('INSERT INTO recipe_items (recipe_id, item_id, grams_per_batch) VALUES ($1,$2,1000)', [id, item]);
  const splits = [{ item_id: item, lot_id: lot, quantity: 1 }];
  const save = (recipe_id, extra = {}) => api().post('/api/batches/baking/group').set(auth()).send({
    batch_number: '1288', production_date: '2026-12-01', baking_employees: ['A'], ignore_split_mismatch: true,
    runs: [{ recipe_id, bins_large: 0, bins_small: 1, splits }], ...extra
  });
  const flavors = async () => (await pool.query("SELECT recipe_id FROM production_batches WHERE batch_number = '1288'")).rows.map((r) => r.recipe_id).sort();

  expect((await save(recipe)).status).toBe(200);
  expect((await save(cocoa)).status).toBe(200);
  expect(await flavors()).toEqual([recipe, cocoa].sort());

  // Saving a flavor the number already has is refused, not silently replaced.
  const again = await save(cocoa);
  expect(again.status).toBe(409);
  expect(again.body.error).toMatch(/already has Cocoa/);

  // Editing the batch (original_batch_number sent) can still remove a flavor.
  const kept = await one("SELECT id FROM production_batches WHERE batch_number = '1288' AND recipe_id = $1", [recipe]);
  const edit = await save(recipe, { original_batch_number: '1288', runs: [{ id: kept.id, recipe_id: recipe, bins_large: 0, bins_small: 2, splits }] });
  expect(edit.status).toBe(200);
  expect(await flavors()).toEqual([recipe]);
});

test('one flavor can be edited while another of the same number is shipped', async () => {
  const rows = async () => (await pool.query("SELECT id, recipe_id, status, bins_small_count::float AS small FROM production_batches WHERE batch_number = '1288' ORDER BY created_at")).rows;
  const lot = await one("SELECT id, item_id FROM warehouse_lots WHERE lot_number = 'BK'");
  const splits = [{ item_id: lot.item_id, lot_id: lot.id, quantity: 1 }];
  const [kept] = await rows();
  const other = (await one("SELECT recipe_id FROM recipe_items WHERE recipe_id <> $1 LIMIT 1", [kept.recipe_id])).recipe_id;
  const body = { batch_number: '1288', production_date: '2026-12-01', baking_employees: ['A'], ignore_split_mismatch: true };
  const post = (extra) => api().post('/api/batches/baking/group').set(auth()).send({ ...body, ...extra });
  expect((await post({ runs: [{ recipe_id: other, bins_large: 1, bins_small: 0, splits }] })).status).toBe(200);
  await pool.query("UPDATE production_batches SET status = 'Partially Shipped' WHERE id = $1", [kept.id]);

  // Large entered by mistake: edit just this flavor. The shipped one is not sent and stays.
  const wrong = (await rows()).find((r) => r.recipe_id === other);
  const run = { id: wrong.id, recipe_id: other, bins_large: 0, bins_small: 1, splits };
  expect((await post({ original_batch_number: '1288', runs: [run] })).status).toBe(200);
  const after = await rows();
  expect(after.map((r) => r.status).sort()).toEqual(['In Production', 'Partially Shipped']);
  expect(after.find((r) => r.id === wrong.id).small).toBe(1);

  // A second copy of the shipped flavor is still refused.
  const dup = await post({ original_batch_number: '1288', runs: [run, { recipe_id: kept.recipe_id, bins_large: 0, bins_small: 1, splits }] });
  expect(dup.status).toBe(409);
});
