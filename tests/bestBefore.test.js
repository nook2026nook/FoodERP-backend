// Best before date: the client's rule, the backfill formula, overrides, and where it is returned.
const { api, pool, resetDb, userToken } = require('./helpers');
const { bestBeforeFor, applyBestBefore } = require('../utils/bestBefore');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let recipeId;

const CASES = [
  ['2026-12-01', '2027-12-27'], // December -> next December
  ['2026-01-15', '2027-01-27'], // January
  ['2026-01-31', '2027-01-27'], // end of a month: still the 27th
  ['2026-12-31', '2027-12-27'], // last day of the year
  ['2024-02-29', '2025-02-27'], // leap day
  ['2027-02-28', '2028-02-27']  // into a leap year
];

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  recipeId = (await pool.query("INSERT INTO recipes (name) VALUES ('Honey Almond') RETURNING id")).rows[0].id;
});
afterAll(async () => { await pool.end(); });

test('the 27th of the production month, one year later', () => {
  for (const [made, bbd] of CASES) expect(bestBeforeFor(made)).toBe(bbd);
  expect(() => bestBeforeFor(null)).toThrow(/production date/);
  expect(() => bestBeforeFor('12/01/2026')).toThrow();
});

test('the SQL backfill in migration 016 gives the same dates', async () => {
  for (const [made, bbd] of CASES) {
    const { rows: [r] } = await pool.query(
      'SELECT make_date(EXTRACT(YEAR FROM $1::date)::int + 1, EXTRACT(MONTH FROM $1::date)::int, 27) AS d', [made]
    );
    expect(r.d).toBe(bbd);
  }
});

test('the rule follows the production date until the user types a date; null goes back to the rule', async () => {
  const { rows: [b] } = await pool.query(
    "INSERT INTO production_batches (batch_number, recipe_id, production_date, bins_count, status) VALUES ('BBD-1',$1,'2026-12-05',2,'In Production') RETURNING id",
    [recipeId]
  );
  const read = async () => (await pool.query('SELECT best_before_date, best_before_manual FROM production_batches WHERE id = $1', [b.id])).rows[0];

  await applyBestBefore(pool, b.id);
  expect(await read()).toEqual({ best_before_date: '2027-12-27', best_before_manual: false });

  await pool.query("UPDATE production_batches SET production_date = '2027-01-03' WHERE id = $1", [b.id]);
  await applyBestBefore(pool, b.id);
  expect(await read()).toEqual({ best_before_date: '2028-01-27', best_before_manual: false });

  await applyBestBefore(pool, b.id, '2027-11-30');
  await pool.query("UPDATE production_batches SET production_date = '2027-02-03' WHERE id = $1", [b.id]);
  await applyBestBefore(pool, b.id);
  expect(await read()).toEqual({ best_before_date: '2027-11-30', best_before_manual: true });

  await applyBestBefore(pool, b.id, null);
  expect(await read()).toEqual({ best_before_date: '2028-02-27', best_before_manual: false });
});

test('a planned batch gets the BBD from the rule or the typed date, and every batch read returns it', async () => {
  let res = await api().post('/api/batches/plan').set(auth(admin))
    .send({ batch_number: 'BBD-2', recipe_id: recipeId, production_date: '2026-12-10', bins_count: 2 });
  expect(res.status).toBe(201);
  expect(res.body).toMatchObject({ best_before_date: '2027-12-27', best_before_manual: false });

  res = await api().post('/api/batches/plan').set(auth(admin))
    .send({ batch_number: 'BBD-3', recipe_id: recipeId, production_date: '2026-12-10', bins_count: 2, best_before_date: '2027-06-30' });
  expect(res.body).toMatchObject({ best_before_date: '2027-06-30', best_before_manual: true });
  expect((await api().post('/api/batches/plan').set(auth(admin))
    .send({ batch_number: 'BBD-4', recipe_id: recipeId, bins_count: 2, best_before_date: '30/06/2027' })).status).toBe(400);

  const list = await api().get('/api/batches').set(auth(admin));
  expect(list.body.find((b) => b.batch_number === 'BBD-3')).toMatchObject({ best_before_date: '2027-06-30', best_before_manual: true });

  // Finished stock (packaging -> stock, Amazon suggestions) and recall carry it too.
  const id = list.body.find((b) => b.batch_number === 'BBD-2').id;
  await pool.query("UPDATE production_batches SET status = 'Released', packaged_at = NOW() WHERE id = $1", [id]);
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g) VALUES ($1, 3)', [id]);
  const stock = await api().get(`/api/inventory/batches?recipe_id=${recipeId}&format=575g`).set(auth(admin));
  expect(stock.body.find((s) => s.batch_number === 'BBD-2')).toMatchObject({ best_before_date: '2027-12-27', boxes_on_hand: 3 });
  const recall = await api().get('/api/recall/batch/BBD-2').set(auth(admin));
  expect(recall.body.batches[0]).toMatchObject({ best_before_date: '2027-12-27' });
});
