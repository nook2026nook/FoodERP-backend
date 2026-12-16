// Future demand & material forecasting: the pure math (hand-made numbers), then the real tables, CSV and access.
const jwt = require('jsonwebtoken');
const config = require('../config');
const { api, pool, resetDb, userToken } = require('./helpers');
const { computeForecast, forecastCsv, HORIZON_WEEKS } = require('../utils/forecast');

const auth = (token) => ({ Authorization: `Bearer ${token}` });

// ---------------------------------------------------------------------------------------------
// Pure math. 70 look-back days = exactly 10 weeks, so a weekly rate is history / 10.
// ---------------------------------------------------------------------------------------------
const catalog = {
  flour: { name: 'Flour', category: 'Baking', unit_type: 'kg', unit_pack_size: 25, cost_per_pack: 40, on_hand: 10 },
  oats: { name: 'Oats', category: 'Baking', unit_type: 'kg', unit_pack_size: 20, cost_per_pack: 30, on_hand: 20 },
  bag: { name: 'Bag 575', category: 'Packaging', unit_type: 'units', unit_pack_size: 100, cost_per_pack: 30, on_hand: 10 },
  box: { name: 'Shipper box', category: 'Packaging', unit_type: 'units', unit_pack_size: 50, cost_per_pack: 25, on_hand: 0 },
  label: { name: 'Batch label', category: 'Packaging', unit_type: 'units', unit_pack_size: 10, cost_per_pack: 5, on_hand: 0 },
  film: { name: 'Film', category: 'Packaging', unit_type: 'kg', unit_pack_size: 5, cost_per_pack: 12, on_hand: 0 }
};
const recipe = (over = {}) => ({
  id: 'r1', name: 'Honey Almond', total_baking_grams: 10000, wastage_percent: 0, scale_basis: 'batch',
  hist: { prod_575: 30, prod_312: 10, ship_575: 5, ship_312: 40 },
  items: [{ item_id: 'flour', grams_per_batch: 6000 }, { item_id: 'oats', grams_per_batch: 4000 }],
  packaging: [
    { item_id: 'bag', amount: 1, measure: 'units', assignment: 'bag575' },
    { item_id: 'box', amount: 1, measure: 'units', assignment: 'box575' },
    { item_id: 'label', amount: 2, measure: 'units', assignment: 'batch' },
    { item_id: 'film', amount: 5, measure: 'grams', assignment: 'bag312' }
  ],
  ...over
});
const run = (over = {}) => computeForecast({
  horizon: 'weekly', lookbackDays: 70, growthPct: 0, basis: 'production', recipes: [recipe()], catalog, ...over
});
const boxes = (r) => [r.flavors[0].boxes_575, r.flavors[0].boxes_312];
const mat = (r, name) => r.materials.find((m) => m.name === name);

describe('forecast math', () => {
  test('weekly rate x horizon weeks x growth buffer, rounded up per size', () => {
    expect(HORIZON_WEEKS).toEqual({ weekly: 1, monthly: 4.33, quarterly: 13, yearly: 52 });
    // 575g: 30 boxes / 10 weeks = 3 a week; 312g: 10 / 10 = 1 a week. No buffer: an exact 3 stays 3 (not 4).
    expect(boxes(run({ horizon: 'weekly' }))).toEqual([3, 1]);
    expect(boxes(run({ horizon: 'monthly' }))).toEqual([13, 5]);       // 12.99 and 4.33 round up
    expect(boxes(run({ horizon: 'quarterly' }))).toEqual([39, 13]);
    expect(boxes(run({ horizon: 'yearly' }))).toEqual([156, 52]);
    // 10% buffer: 3.3 -> 4 and 1.1 -> 2; monthly 12.99 x 1.1 = 14.289 -> 15 and 4.33 x 1.1 = 4.763 -> 5.
    expect(boxes(run({ horizon: 'weekly', growthPct: 10 }))).toEqual([4, 2]);
    expect(boxes(run({ horizon: 'monthly', growthPct: 10 }))).toEqual([15, 5]);
    // A longer look-back dilutes the rate: 140 days = 20 weeks.
    expect(boxes(run({ horizon: 'yearly', lookbackDays: 140 }))).toEqual([78, 26]);
    expect(run({ horizon: 'monthly', growthPct: 10 }).params).toEqual({
      horizon: 'monthly', horizon_weeks: 4.33, lookback_days: 70, growth_pct: 10, basis: 'production'
    });
  });

  test('combined takes the higher of production and shipments per recipe, with that side\'s size split', () => {
    // production 30 + 10 = 40 boxes; shipments 5 + 40 = 45 boxes: shipments are higher.
    expect(boxes(run({ basis: 'production' }))).toEqual([3, 1]);
    expect(boxes(run({ basis: 'shipments' }))).toEqual([1, 4]);       // 0.5 a week rounds up to 1; 4 a week
    expect(boxes(run({ basis: 'combined' }))).toEqual([1, 4]);
    // Production higher (40 vs 25): combined follows production.
    const lowShip = recipe({ hist: { prod_575: 30, prod_312: 10, ship_575: 5, ship_312: 20 } });
    expect(boxes(run({ basis: 'combined', recipes: [lowShip] }))).toEqual([3, 1]);
    // Equal totals: production.
    const equal = recipe({ hist: { prod_575: 30, prod_312: 10, ship_575: 10, ship_312: 30 } });
    expect(boxes(run({ basis: 'combined', recipes: [equal] }))).toEqual([3, 1]);
    // Decided per recipe: one flavor follows production, the other shipments.
    const other = recipe({ id: 'r2', name: 'Cocoa', items: [], packaging: [], hist: { prod_575: 10, prod_312: 0, ship_575: 20, ship_312: 0 } });
    const both = run({ basis: 'combined', recipes: [recipe(), other] });
    expect(both.flavors.map((f) => [f.boxes_575, f.boxes_312])).toEqual([[1, 4], [2, 0]]);
  });

  test('bags, dough and batches follow the boxes', () => {
    const f = run().flavors[0];
    expect(f).toMatchObject({ boxes_575: 3, boxes_312: 1, bags_575: 36, bags_312: 12, wastage_percent: 0, hist_boxes_575: 30, hist_boxes_312: 10, hist_shipped_boxes: 45 });
    expect(f.dough_kg).toBe(24.44);                  // 36 x 575 g + 12 x 312 g = 24 444 g
    expect(f.batches).toBe(2.44);                    // 24 444 g / 10 000 g
    expect(run().totals).toMatchObject({ boxes_575: 3, boxes_312: 1, batches: 2.44 });
  });

  test('wastage grosses the dough up the way Production Planning does', () => {
    const r = run({ recipes: [recipe({ wastage_percent: 2.5 })] });
    expect(r.flavors[0].dough_kg).toBe(24.44);       // net dough is unchanged
    expect(r.flavors[0].gross_dough_kg).toBeCloseTo(24.444 / 0.975, 2);
    expect(r.flavors[0].batches).toBeCloseTo(24444 / 0.975 / 10000, 2);
    expect(mat(r, 'Flour').required).toBeCloseTo((6000 / 1000) * (24444 / 0.975 / 10000), 3);
  });

  test('materials: baking per batch, packaging by assignment, required vs on hand, packs to order', () => {
    const r = run();
    const flour = mat(r, 'Flour');
    expect(flour).toMatchObject({ category: 'Baking', unit: 'kg', required: 14.666, on_hand: 10, shortfall: 4.666, pack_size: 25, packs_to_order: 1, cost_per_pack: 40, order_cost: 40, status: 'Order 1 pack' });
    // Covered: nothing to order, no cost.
    expect(mat(r, 'Oats')).toMatchObject({ required: 9.778, on_hand: 20, shortfall: 0, packs_to_order: 0, order_cost: 0, status: 'Covered' });
    // Packaging: bag575 = per 575g bag (36), box575 = per 575g box (3), batch = per batch (2 x 2.4444), grams = kg.
    expect(mat(r, 'Bag 575')).toMatchObject({ required: 36, on_hand: 10, shortfall: 26, packs_to_order: 1, order_cost: 30 });
    expect(mat(r, 'Shipper box')).toMatchObject({ required: 3, shortfall: 3, packs_to_order: 1, order_cost: 25 });
    expect(mat(r, 'Batch label')).toMatchObject({ required: 4.889, packs_to_order: 1, order_cost: 5 });
    expect(mat(r, 'Film')).toMatchObject({ unit: 'kg', required: 0.06, packs_to_order: 1, order_cost: 12 });   // 5 g x 12 bags
    expect(r.totals.purchase_cost).toBe(112);
    // Baking first, then packaging, each by name.
    expect(r.materials.map((m) => m.name)).toEqual(['Flour', 'Oats', 'Bag 575', 'Batch label', 'Film', 'Shipper box']);
    // Grams per bag: the batch grams scaled to one bag; packaging has none.
    expect(flour).toMatchObject({ grams_per_bag_575: 345, grams_per_bag_312: 187.2 });
    expect(mat(r, 'Oats')).toMatchObject({ grams_per_bag_575: 230, grams_per_bag_312: 124.8 });
    expect(mat(r, 'Film')).toMatchObject({ grams_per_bag_575: null, grams_per_bag_312: null });
  });

  test('packs to order round up exactly: a whole number of packs is not bumped, a sliver is', () => {
    // 5 boxes of 575g = 60 bags = 34 500 g of dough = 34.5 batches of 1 000 g: 34.5 kg of an item at 1 kg a batch.
    const small = (onHand) => computeForecast({
      horizon: 'weekly', lookbackDays: 70, growthPct: 0, basis: 'production',
      recipes: [{ id: 'r', name: 'R', total_baking_grams: 1000, wastage_percent: 0, hist: { prod_575: 50 }, items: [{ item_id: 'x', grams_per_batch: 1000 }], packaging: [] }],
      catalog: { x: { name: 'X', category: 'Baking', unit_type: 'kg', unit_pack_size: 12.5, cost_per_pack: 8, on_hand: onHand } }
    }).materials[0];
    expect(small(9.5)).toMatchObject({ required: 34.5, shortfall: 25, packs_to_order: 2, order_cost: 16, status: 'Order 2 packs' });
    expect(small(9.4)).toMatchObject({ shortfall: 25.1, packs_to_order: 3, order_cost: 24 });
    expect(small(34.5)).toMatchObject({ shortfall: 0, packs_to_order: 0, status: 'Covered' });
    expect(small(100)).toMatchObject({ shortfall: 0, packs_to_order: 0 });  // more on hand than needed
  });

  test('a recipe with no history gives zeros and asks for nothing', () => {
    const r = run({ recipes: [recipe({ hist: {} })] });
    expect(r.flavors[0]).toMatchObject({ boxes_575: 0, boxes_312: 0, bags_575: 0, bags_312: 0, dough_kg: 0, batches: 0, hist_boxes_575: 0, hist_shipped_boxes: 0 });
    expect(r.materials).toEqual([]);
    expect(r.totals).toEqual({ boxes_575: 0, boxes_312: 0, batches: 0, purchase_cost: 0 });
    // And a recipe with no baking grams has no batches, yet its per-box packaging is still needed.
    const noFormula = run({ recipes: [recipe({ total_baking_grams: 0, items: [] })] });
    expect(noFormula.flavors[0].batches).toBe(0);
    expect(mat(noFormula, 'Shipper box').required).toBe(3);
    expect(mat(noFormula, 'Batch label')).toBeUndefined();
  });

  test('an ingredient shared by flavors is summed, with grams per bag weighted by the forecast bags', () => {
    const second = recipe({
      id: 'r2', name: 'Cocoa', total_baking_grams: 8000, hist: { prod_575: 20, prod_312: 0 },
      items: [{ item_id: 'flour', grams_per_batch: 4000 }], packaging: []
    });
    const r = run({ recipes: [recipe(), second] });
    const flour = mat(r, 'Flour');
    // Honey Almond 14.6664 kg + Cocoa (24 bags x 575 g = 13 800 g = 1.725 batches x 4 kg = 6.9 kg).
    expect(flour.required).toBe(21.566);
    expect(flour.by_flavor).toEqual([
      { recipe_id: 'r1', recipe_name: 'Honey Almond', required: 14.666 }, { recipe_id: 'r2', recipe_name: 'Cocoa', required: 6.9 }
    ]);
    // (345 g x 36 bags + 287.5 g x 24 bags) / 60 bags = 322 g per 575g bag.
    expect(flour.grams_per_bag_575).toBe(322);
  });

  test('bad parameters are refused', () => {
    expect(() => run({ horizon: 'daily' })).toThrow(/horizon/);
    expect(() => run({ basis: 'guess' })).toThrow(/basis/);
    expect(() => run({ lookbackDays: 0 })).toThrow(/lookbackDays/);
  });

  test('the CSV has the parameters, then the flavor section, then the materials section', () => {
    const r = { ...run(), period: { from: '2026-10-01', to: '2026-12-29' } };
    r.materials[0].name = '=HYPERLINK("x")';
    const lines = forecastCsv(r, '2026-12-29').trim().split('\r\n');
    expect(lines.slice(0, 7)).toEqual([
      'FoodTrace ERP - Future Demand & Material Forecast',
      'Generated,2026-12-29',
      'Basis,production',
      'Horizon,weekly,1 weeks',
      'Look-back days,70,2026-10-01 to 2026-12-29',
      'Growth buffer %,0',
      'Total boxes 575g,3,Total boxes 312g,1,Batches,2.44,Purchase cost,112'
    ]);
    expect(lines).toContain('FLAVOR FORECAST');
    expect(lines).toContain('INGREDIENT & PACKAGING FORECAST');
    expect(lines.indexOf('FLAVOR FORECAST')).toBeLessThan(lines.indexOf('INGREDIENT & PACKAGING FORECAST'));
    expect(lines).toContain('Honey Almond,30,10,45,3,1,36,12,24.44,24.44,2.44');
    expect(lines.some((l) => l.startsWith('"\'=HYPERLINK(""x"")",Baking,kg,345,187.2,14.666,10,4.666,25,1,40,40,Order 1 pack'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// The real tables, the endpoint and its access rules.
// ---------------------------------------------------------------------------------------------
let admin; let operator; let guest; let custom; let qa; let granted;
const ids = {};

const item = async (name, category, unit, size, cost) => (await pool.query(
  'INSERT INTO master_items (name, category, unit_type, unit_pack_size, cost_per_pack) VALUES ($1,$2,$3,$4,$5) RETURNING id', [name, category, unit, size, cost]
)).rows[0].id;
async function batch(number, daysAgo, status, p) {
  const { rows: [b] } = await pool.query(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, bins_count, status, packaged_at)
     VALUES ($1,$2,CURRENT_DATE - $3::int,2,$4,NOW()) RETURNING id`, [number, ids.honey, daysAgo, status]
  );
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, bags_575g, boxes_312g, bags_312g) VALUES ($1,$2,$3,$4,$5)',
    [b.id, p.b575 || 0, p.g575 || 0, p.b312 || 0, p.g312 || 0]);
}
async function shipment(invoice, daysAgo, source, lines) {
  const { rows: [s] } = await pool.query(
    "INSERT INTO shipments (invoice_number, customer_name, shipped_at, source) VALUES ($1,'Shop',CURRENT_DATE - $2::int,$3) RETURNING id", [invoice, daysAgo, source]
  );
  for (const [recipe, format, unit, quantity] of lines) {
    await pool.query(
      "INSERT INTO shipment_lines (shipment_id, recipe_id, format, unit_type, quantity, allocation_status) VALUES ($1,$2,$3,$4,$5,'unallocated')",
      [s.id, recipe, format, unit, quantity]
    );
  }
}
const get = (token, query = '') => api().get(`/api/forecast${query}`).set(auth(token));

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  operator = await userToken('Production Operator');
  guest = await userToken('View-Only Guest');
  custom = await userToken('Custom Staff');
  qa = await userToken('Quality Assurance (QA)');
  await pool.query(`INSERT INTO users (id, email, password_hash, full_name, role, allowed_menus)
    VALUES ('00000000-0000-4000-8000-000000000001','g@test.local','not-used','G','Custom Staff','{dashboard,future_forecast}')`);
  granted = jwt.sign({ id: '00000000-0000-4000-8000-000000000001', email: 'g@test.local', name: 'G', role: 'Custom Staff', allowedMenus: ['dashboard', 'future_forecast'] }, config.jwtSecret);

  ids.honey = (await pool.query("INSERT INTO recipes (name, total_baking_grams, wastage_percent) VALUES ('Honey Almond', 10000, 0) RETURNING id")).rows[0].id;
  ids.idle = (await pool.query("INSERT INTO recipes (name, total_baking_grams, wastage_percent) VALUES ('Idle Flavor', 5000, 0) RETURNING id")).rows[0].id;
  const flour = await item('Flour', 'Baking', 'kg', 25, 40);
  const oats = await item('Oats', 'Baking', 'kg', 20, 30);
  const bag = await item('Bag 575', 'Packaging', 'units', 100, 30);
  await pool.query('INSERT INTO recipe_items (recipe_id, item_id, grams_per_batch) VALUES ($1,$2,6000), ($1,$3,4000), ($4,$2,2500)', [ids.honey, flour, oats, ids.idle]);
  await pool.query("INSERT INTO recipe_packaging_bom (recipe_id, packaging_id, amount, measure, assignment) VALUES ($1,$2,1,'units','bag575')", [ids.honey, bag]);
  // Flour on hand 10 kg over two lots; a used-up lot adds nothing.
  for (const [lot, qty] of [['F1', 6], ['F2', 4], ['F3', 0]]) {
    await pool.query(
      'INSERT INTO warehouse_lots (lot_number, item_id, packs_received, total_quantity, remaining_quantity) VALUES ($1,$2,1,10,$3)', [lot, flour, qty]
    );
  }

  // History: 30-day window. Production in it: 20 boxes + (6 boxes + 48 bags) = 30 boxes of 575g, 6 boxes of 312g.
  await batch('P-A', 10, 'Released', { b575: 20, b312: 6 });
  await batch('P-B', 20, 'Completed', { b575: 6, g575: 48 });
  await batch('P-OLD', 40, 'Released', { b575: 100 });                 // before the window
  await batch('P-CANCEL', 5, 'Cancelled', { b575: 50 });               // cancelled
  // Shipments in it: 10 boxes + 24 bags (2 boxes) of 575g and, from Amazon, 12 bags (1 box) of 312g.
  await shipment('S-1', 5, 'Manual', [[ids.honey, '575g', 'box', 10]]);
  await shipment('S-2', 8, 'QuickBooks API', [[ids.honey, '575g', 'bag', 24], [null, null, null, 100]]);   // the unmapped line is not counted
  await shipment('AMZ-1', 3, 'Amazon', [[ids.honey, '312g', 'bag', 12]]);
  await shipment('S-OLD', 40, 'Manual', [[ids.honey, '575g', 'box', 50]]);
});
afterAll(async () => { await pool.end(); });

describe('GET /api/forecast', () => {
  test('production basis: packaged boxes in the window, forecast, dough and materials from the real tables', async () => {
    const res = await get(admin, '?horizon=weekly&lookback_days=30&growth_pct=0&basis=production');
    expect(res.status).toBe(200);
    const { rows: [{ f, t }] } = await pool.query("SELECT (CURRENT_DATE - 29)::text AS f, CURRENT_DATE::text AS t");
    expect(res.body.params).toEqual({ horizon: 'weekly', horizon_weeks: 1, lookback_days: 30, growth_pct: 0, basis: 'production' });
    expect(res.body.period).toEqual({ from: f, to: t });

    const honey = res.body.flavors.find((x) => x.recipe_name === 'Honey Almond');
    // 30 boxes / (30 / 7 weeks) = 7 a week of 575g; 6 / 4.2857 = 1.4 -> 2 of 312g.
    expect(honey).toMatchObject({ hist_boxes_575: 30, hist_boxes_312: 6, hist_shipped_boxes: 13, boxes_575: 7, boxes_312: 2, bags_575: 84, bags_312: 24 });
    expect(honey.dough_kg).toBe(55.79);          // 84 x 575 + 24 x 312 = 55 788 g
    expect(honey.batches).toBe(5.58);
    expect(res.body.flavors.find((x) => x.recipe_name === 'Idle Flavor')).toMatchObject({ boxes_575: 0, boxes_312: 0, batches: 0, hist_boxes_575: 0 });
    expect(res.body.totals).toMatchObject({ boxes_575: 7, boxes_312: 2, batches: 5.58 });

    const m = (name) => res.body.materials.find((x) => x.name === name);
    expect(m('Flour')).toMatchObject({ category: 'Baking', unit: 'kg', required: 33.473, on_hand: 10, shortfall: 23.473, pack_size: 25, packs_to_order: 1, cost_per_pack: 40, order_cost: 40, status: 'Order 1 pack' });
    expect(m('Flour').grams_per_bag_575).toBe(345);
    expect(m('Oats')).toMatchObject({ required: 22.315, on_hand: 0, packs_to_order: 2, order_cost: 60, status: 'Order 2 packs' });
    expect(m('Bag 575')).toMatchObject({ category: 'Packaging', unit: 'units', required: 84, packs_to_order: 1, order_cost: 30, grams_per_bag_575: null });
    expect(res.body.totals.purchase_cost).toBe(130);
  });

  test('shipments basis counts boxes, bags / 12 (Amazon included) by the line\'s size; unmapped and old lines are out', async () => {
    const res = await get(admin, '?horizon=weekly&lookback_days=30&growth_pct=0&basis=shipments');
    const honey = res.body.flavors.find((x) => x.recipe_name === 'Honey Almond');
    // 575g: 10 boxes + 24 bags (2) = 12; 312g: 12 bags = 1 box (Amazon source).
    expect(honey).toMatchObject({ hist_shipped_boxes: 13, hist_shipped_boxes_575: 12, hist_shipped_boxes_312: 1, boxes_575: 3, boxes_312: 1 });   // 2.8 -> 3, 0.23 -> 1
  });

  test('combined takes the higher side: here production (36 boxes against 13 shipped)', async () => {
    const res = await get(admin, '?horizon=weekly&lookback_days=30&growth_pct=0&basis=combined');
    expect(res.body.flavors.find((x) => x.recipe_name === 'Honey Almond')).toMatchObject({ boxes_575: 7, boxes_312: 2 });
  });

  test('defaults: monthly, 90 days, 10% growth, combined; a longer window dilutes the rate', async () => {
    const res = await get(admin);
    expect(res.body.params).toEqual({ horizon: 'monthly', horizon_weeks: 4.33, lookback_days: 90, growth_pct: 10, basis: 'combined' });
    // 90 days also holds the 40-day-old batch: 130 boxes / (90 / 7) x 4.33 x 1.1 = 48.2 -> 49; 312g: 6 / 12.86 x 4.33 x 1.1 = 2.2 -> 3.
    expect(res.body.flavors.find((x) => x.recipe_name === 'Honey Almond')).toMatchObject({ hist_boxes_575: 130, boxes_575: 49, boxes_312: 3 });
  });

  test('parameters are validated', async () => {
    for (const q of ['?horizon=daily', '?lookback_days=45', '?lookback_days=abc', '?growth_pct=201', '?growth_pct=-1', '?basis=guess']) {
      const res = await get(admin, q);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid input');
    }
    expect((await get(admin, '?growth_pct=200&lookback_days=365&horizon=yearly')).status).toBe(200);
  });
});

describe('access to the forecast', () => {
  test('menu id future_forecast: administrators and production operators by default; others only when granted', async () => {
    expect(config.menus).toContain('future_forecast');
    expect((await get(admin)).status).toBe(200);
    expect((await get(operator)).status).toBe(200);
    expect((await get(granted)).status).toBe(200);               // a custom list that includes it
    for (const token of [guest, custom, qa]) {
      const res = await get(token);
      expect(res.status).toBe(403);
      expect((await api().get('/api/forecast/export.csv').set(auth(token))).status).toBe(403);
    }
    expect((await api().get('/api/forecast')).status).toBe(401);
    // The login of an operator carries it; a guest's does not.
    const { rows } = await pool.query("SELECT email FROM users WHERE role = 'Production Operator'");
    expect(rows).toHaveLength(1);
    expect(jwt.decode(operator).allowedMenus).toContain('future_forecast');
    expect(jwt.decode(guest).allowedMenus).not.toContain('future_forecast');
  });

  test('administrators can hand the menu to a custom user and the sidebar order accepts it', async () => {
    const res = await api().post('/api/admin/users').set(auth(admin)).send({
      email: 'planner@test.local', password: 'a-long-test-password', full_name: 'Planner', role: 'Custom Staff', allowed_menus: ['dashboard', 'future_forecast']
    });
    expect(res.status).toBe(201);
    expect(res.body.effective_menus).toEqual(['dashboard', 'future_forecast']);
    expect((await api().put('/api/users/me/menu-order').set(auth(operator)).send({ menu_order: ['future_forecast', 'dashboard'] })).status).toBe(200);
  });
});

describe('GET /api/forecast/export.csv', () => {
  test('is a download with the parameters and both sections', async () => {
    const res = await api().get('/api/forecast/export.csv?horizon=weekly&lookback_days=30&growth_pct=0&basis=production').set(auth(operator));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="forecast_weekly_\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = res.text.trim().split('\r\n');
    expect(lines[0]).toBe('FoodTrace ERP - Future Demand & Material Forecast');
    expect(lines).toContain('Basis,production');
    expect(lines).toContain('Horizon,weekly,1 weeks');
    expect(lines).toContain('FLAVOR FORECAST');
    expect(lines).toContain('INGREDIENT & PACKAGING FORECAST');
    expect(lines).toContain('Honey Almond,30,6,13,7,2,84,24,55.79,55.79,5.58');
    expect(lines.some((l) => l.startsWith('Flour,Baking,kg,345,'))).toBe(true);
    expect((await api().get('/api/forecast/export.csv?horizon=daily').set(auth(admin))).status).toBe(400);
  });
});
