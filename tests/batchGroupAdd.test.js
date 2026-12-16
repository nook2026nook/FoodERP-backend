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
