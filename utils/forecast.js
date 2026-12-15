/**
 * Future Demand & Material Forecasting.
 * Logic from the client's forecasting screen, computed from the real tables:
 *   weekly rate = history boxes / (look-back days / 7)
 *   forecast    = weekly rate x horizon weeks x (1 + growth buffer %)   (boxes, rounded up per size)
 *   dough       = bags x grams per bag; wastage grossed up like Production Planning (net / (1 - wastage%))
 *   batches     = gross dough grams / recipe.total_baking_grams        (a "batch" is the recipe's formula;
 *                                                                        for bin-basis recipes that is one bin)
 *   materials   = baking: grams_per_batch / 1000 x batches; packaging: BOM amount x the count its assignment names
 * computeForecast() is pure (no database); loadForecast() reads Postgres and calls it.
 */
const { BAGS_PER_BOX } = require('./production');

const HORIZON_WEEKS = { weekly: 1, monthly: 4.33, quarterly: 13, yearly: 52 };
const LOOKBACK_DAYS = [30, 90, 180, 365];
const BASES = ['production', 'shipments', 'combined'];
const BAG_GRAMS = { 575: 575, 312: 312 }; // grams of product per bag, as in utils/costing.js

const num = (v) => Number(v) || 0;
const clean = (x) => Math.round(x * 1e6) / 1e6;          // drops float noise (3.0000000001) before a ceil
const ceilClean = (x) => Math.ceil(clean(x));
const round = (x, places) => Math.round((x + Number.EPSILON) * 10 ** places) / 10 ** places;

/**
 * Boxes per size the history says we sell: production = packaged boxes (bags / 12 count as fractions of a box),
 * shipments = shipped boxes, combined = whichever total is higher for the recipe, with that side's size split.
 */
function historyBoxes(hist, basis) {
  const prod = { b575: num(hist.prod_575), b312: num(hist.prod_312) };
  const ship = { b575: num(hist.ship_575), b312: num(hist.ship_312) };
  if (basis === 'production') return prod;
  if (basis === 'shipments') return ship;
  return ship.b575 + ship.b312 > prod.b575 + prod.b312 ? ship : prod;
}

/**
 * @param {object} input
 * @param {string} input.horizon weekly | monthly | quarterly | yearly
 * @param {number} input.lookbackDays days of history behind the rate
 * @param {number} input.growthPct growth buffer, percent
 * @param {string} input.basis production | shipments | combined
 * @param {Array}  input.recipes [{ id, name, total_baking_grams, wastage_percent, scale_basis,
 *                                  hist: { prod_575, prod_312, ship_575, ship_312 },
 *                                  items: [{ item_id, grams_per_batch }],
 *                                  packaging: [{ item_id, amount, measure, assignment }] }]
 * @param {object} input.catalog item_id -> { name, category, unit_type, unit_pack_size, cost_per_pack, on_hand }
 */
function computeForecast({ horizon, lookbackDays, growthPct, basis, recipes, catalog }) {
  const weeks = HORIZON_WEEKS[horizon];
  if (!weeks) throw new Error(`Unknown horizon ${horizon}`);
  if (!BASES.includes(basis)) throw new Error(`Unknown basis ${basis}`);
  const lookbackWeeks = num(lookbackDays) / 7;
  if (lookbackWeeks <= 0) throw new Error('lookbackDays must be above 0');
  const buffer = 1 + num(growthPct) / 100;

  const flavors = [];
  const used = new Map(); // item_id -> { baking, packaging, required, flavors: [] }
  const touch = (itemId) => {
    if (!used.has(itemId)) used.set(itemId, { baking: false, required: 0, flavors: [] });
    return used.get(itemId);
  };

  for (const recipe of recipes) {
    const hist = historyBoxes(recipe.hist || {}, basis);
    const boxes575 = ceilClean((hist.b575 / lookbackWeeks) * weeks * buffer);
    const boxes312 = ceilClean((hist.b312 / lookbackWeeks) * weeks * buffer);
    const bags575 = boxes575 * BAGS_PER_BOX;
    const bags312 = boxes312 * BAGS_PER_BOX;
    const doughGrams = bags575 * BAG_GRAMS[575] + bags312 * BAG_GRAMS[312];
    const wastage = Math.min(Math.max(num(recipe.wastage_percent), 0), 99);
    const grossGrams = doughGrams / (1 - wastage / 100);
    const batchGrams = num(recipe.total_baking_grams);
    const batches = batchGrams > 0 ? grossGrams / batchGrams : 0;

    const shipped = num(recipe.hist?.ship_575) + num(recipe.hist?.ship_312);
    flavors.push({
      recipe_id: recipe.id,
      recipe_name: recipe.name,
      scale_basis: recipe.scale_basis || 'batch',
      hist_boxes_575: round(num(recipe.hist?.prod_575), 2),
      hist_boxes_312: round(num(recipe.hist?.prod_312), 2),
      hist_shipped_boxes: round(shipped, 2),
      hist_shipped_boxes_575: round(num(recipe.hist?.ship_575), 2),
      hist_shipped_boxes_312: round(num(recipe.hist?.ship_312), 2),
      boxes_575: boxes575,
      boxes_312: boxes312,
      bags_575: bags575,
      bags_312: bags312,
      dough_kg: round(doughGrams / 1000, 2),
      wastage_percent: wastage,
      gross_dough_kg: round(grossGrams / 1000, 2),
      batches: round(batches, 2)
    });

    // Baking ingredients: grams per batch x batches. Per bag = the batch grams scaled to one bag of that size.
    for (const row of recipe.items || []) {
      const grams = num(row.grams_per_batch);
      const entry = touch(row.item_id);
      const required = (grams / 1000) * batches;
      entry.baking = true;
      entry.required += required;
      entry.flavors.push({
        recipe_id: recipe.id, recipe_name: recipe.name, required,
        grams_per_bag_575: batchGrams > 0 ? (grams * BAG_GRAMS[575]) / batchGrams : 0,
        grams_per_bag_312: batchGrams > 0 ? (grams * BAG_GRAMS[312]) / batchGrams : 0,
        bags_575: bags575, bags_312: bags312
      });
    }

    // Packaging: the assignment says what the amount is per (same rule as utils/production.js):
    // bag575 / bag312 = per bag, box575 / box312 = per box, batch = per batch; grams rows are kg.
    const counts = { bag575: bags575, bag312: bags312, box575: boxes575, box312: boxes312, batch: batches };
    for (const row of recipe.packaging || []) {
      const count = counts[row.assignment] ?? counts.batch;
      const qty = row.measure === 'grams' ? (num(row.amount) * count) / 1000 : num(row.amount) * count;
      const entry = touch(row.item_id);
      entry.required += qty;
      entry.flavors.push({ recipe_id: recipe.id, recipe_name: recipe.name, required: qty });
    }
  }

  const materials = [];
  for (const [itemId, entry] of used) {
    const item = catalog[itemId];
    if (!item || entry.required <= 0) continue;
    const onHand = num(item.on_hand);
    const shortfall = Math.max(0, clean(entry.required - onHand));
    const packSize = num(item.unit_pack_size);
    const packs = shortfall > 0 && packSize > 0 ? ceilClean(shortfall / packSize) : 0;
    const costPerPack = num(item.cost_per_pack);

    // Grams per bag of an ingredient that several flavors use: weighted by the forecast bags of those flavors.
    const gpb = (key, bagsKey) => {
      const rows = entry.flavors.filter((f) => f[key] !== undefined);
      if (!entry.baking || !rows.length) return null;
      const weight = rows.reduce((a, f) => a + f[bagsKey], 0);
      return round(weight > 0 ? rows.reduce((a, f) => a + f[key] * f[bagsKey], 0) / weight : rows.reduce((a, f) => a + f[key], 0) / rows.length, 3);
    };

    materials.push({
      item_id: itemId,
      name: item.name,
      category: item.category,
      unit: item.unit_type,
      grams_per_bag_575: gpb('grams_per_bag_575', 'bags_575'),
      grams_per_bag_312: gpb('grams_per_bag_312', 'bags_312'),
      required: round(entry.required, 3),
      on_hand: round(onHand, 3),
      shortfall: round(shortfall, 3),
      pack_size: packSize,
      packs_to_order: packs,
      cost_per_pack: costPerPack,
      order_cost: round(packs * costPerPack, 2),
      status: packs > 0 ? `Order ${packs} pack${packs === 1 ? '' : 's'}` : 'Covered',
      by_flavor: entry.flavors.map((f) => ({ recipe_id: f.recipe_id, recipe_name: f.recipe_name, required: round(f.required, 3) }))
    });
  }
  materials.sort((a, b) => (a.category === b.category ? a.name.localeCompare(b.name) : a.category === 'Baking' ? -1 : 1));

  return {
    params: { horizon, horizon_weeks: weeks, lookback_days: lookbackDays, growth_pct: num(growthPct), basis },
    totals: {
      boxes_575: flavors.reduce((a, f) => a + f.boxes_575, 0),
      boxes_312: flavors.reduce((a, f) => a + f.boxes_312, 0),
      batches: round(flavors.reduce((a, f) => a + f.batches, 0), 2),
      purchase_cost: round(materials.reduce((a, m) => a + m.order_cost, 0), 2)
    },
    flavors,
    materials
  };
}

/** Read the real tables for a forecast. History windows are the look-back days ending today (inclusive). */
async function loadForecast(db, { horizon, lookbackDays, growthPct, basis }) {
  const { rows: [win] } = await db.query(
    'SELECT CURRENT_DATE AS to_date, (CURRENT_DATE - ($1::int - 1)) AS from_date', [lookbackDays]
  );
  const period = { from: win.from_date, to: win.to_date };

  const [recipes, items, bom, catalog, lots, production, shipments] = await Promise.all([
    db.query('SELECT id, name, total_baking_grams, wastage_percent, scale_basis FROM recipes ORDER BY name'),
    db.query('SELECT recipe_id, item_id, grams_per_batch FROM recipe_items'),
    db.query('SELECT recipe_id, packaging_id AS item_id, amount, measure, assignment FROM recipe_packaging_bom'),
    db.query('SELECT id, name, category, unit_type, unit_pack_size, cost_per_pack FROM master_items'),
    db.query('SELECT item_id, SUM(remaining_quantity) AS on_hand FROM warehouse_lots GROUP BY item_id'),
    // Packaged boxes of batches made in the window (cancelled batches out; a batch with no packaging row has none).
    db.query(
      `SELECT b.recipe_id,
              SUM(p.boxes_575g + p.bags_575g / 12.0) AS prod_575, SUM(p.boxes_312g + p.bags_312g / 12.0) AS prod_312
         FROM production_batches b JOIN batch_packaging p ON p.batch_id = b.id
        WHERE b.status <> 'Cancelled' AND b.production_date BETWEEN $1 AND $2
        GROUP BY b.recipe_id`, [period.from, period.to]
    ),
    // Boxes on invoices / dispatches / Amazon shipments in the window (box = 1, bag = 1/12), by the line's own size.
    // Voided and deleted invoices are removed from the table, so every row here is real; unmapped lines have no recipe.
    db.query(
      `SELECT l.recipe_id, l.format,
              SUM(CASE WHEN l.unit_type = 'box' THEN l.quantity ELSE l.quantity / 12.0 END) AS boxes
         FROM shipment_lines l JOIN shipments s ON s.id = l.shipment_id
        WHERE l.recipe_id IS NOT NULL AND l.format IS NOT NULL AND l.unit_type IS NOT NULL
          AND s.shipped_at BETWEEN $1 AND $2
        GROUP BY l.recipe_id, l.format`, [period.from, period.to]
    )
  ]);

  const onHand = new Map(lots.rows.map((r) => [r.item_id, num(r.on_hand)]));
  const catalogById = Object.fromEntries(catalog.rows.map((i) => [i.id, { ...i, on_hand: onHand.get(i.id) || 0 }]));
  const histBy = new Map();
  const hist = (id) => {
    if (!histBy.has(id)) histBy.set(id, { prod_575: 0, prod_312: 0, ship_575: 0, ship_312: 0 });
    return histBy.get(id);
  };
  for (const r of production.rows) Object.assign(hist(r.recipe_id), { prod_575: num(r.prod_575), prod_312: num(r.prod_312) });
  for (const r of shipments.rows) hist(r.recipe_id)[r.format === '312g' ? 'ship_312' : 'ship_575'] += num(r.boxes);

  const result = computeForecast({
    horizon, lookbackDays, growthPct, basis, catalog: catalogById,
    recipes: recipes.rows.map((r) => ({
      ...r,
      hist: histBy.get(r.id) || {},
      items: items.rows.filter((i) => i.recipe_id === r.id),
      packaging: bom.rows.filter((b) => b.recipe_id === r.id)
    }))
  });
  return { params: result.params, period, totals: result.totals, flavors: result.flavors, materials: result.materials };
}

// CSV cell: quoted when needed; text that a spreadsheet would run as a formula gets a leading apostrophe.
function cell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvRow = (cells) => cells.map(cell).join(',');

/** Two sections (flavor forecast, ingredient & packaging forecast) under a header with the parameters. */
function forecastCsv(result, generatedOn) {
  const { params, period, totals } = result;
  const lines = [
    csvRow(['FoodTrace ERP - Future Demand & Material Forecast']),
    csvRow(['Generated', generatedOn]),
    csvRow(['Basis', params.basis]),
    csvRow(['Horizon', params.horizon, `${params.horizon_weeks} weeks`]),
    csvRow(['Look-back days', params.lookback_days, `${period.from} to ${period.to}`]),
    csvRow(['Growth buffer %', params.growth_pct]),
    csvRow(['Total boxes 575g', totals.boxes_575, 'Total boxes 312g', totals.boxes_312, 'Batches', totals.batches, 'Purchase cost', totals.purchase_cost]),
    '',
    csvRow(['FLAVOR FORECAST']),
    csvRow(['Flavor', 'History boxes 575g', 'History boxes 312g', 'History shipped boxes', 'Forecast boxes 575g', 'Forecast boxes 312g',
      'Bags 575g', 'Bags 312g', 'Dough kg', 'Gross dough kg (with wastage)', 'Batches']),
    ...result.flavors.map((f) => csvRow([f.recipe_name, f.hist_boxes_575, f.hist_boxes_312, f.hist_shipped_boxes, f.boxes_575, f.boxes_312,
      f.bags_575, f.bags_312, f.dough_kg, f.gross_dough_kg, f.batches])),
    '',
    csvRow(['INGREDIENT & PACKAGING FORECAST']),
    csvRow(['Item', 'Category', 'Unit', 'Grams per 575g bag', 'Grams per 312g bag', 'Required', 'On hand', 'Shortfall', 'Pack size',
      'Packs to order', 'Cost per pack', 'Order cost', 'Status']),
    ...result.materials.map((m) => csvRow([m.name, m.category, m.unit, m.grams_per_bag_575, m.grams_per_bag_312, m.required, m.on_hand,
      m.shortfall, m.pack_size, m.packs_to_order, m.cost_per_pack, m.order_cost, m.status]))
  ];
  return `${lines.join('\r\n')}\r\n`;
}

module.exports = { computeForecast, loadForecast, forecastCsv, HORIZON_WEEKS, LOOKBACK_DAYS, BASES };
