// Amazon Vendor Central PO sync. fetch is mocked: no network, no real keys.
const { api, pool, resetDb, userToken } = require('./helpers');
const config = require('../config');
const amazonClient = require('../utils/amazonClient');
const { syncPurchaseOrders } = require('../utils/amazonSync');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let clerk; let recipeId;

// Shapes follow the SP-API vendorOrders model: money amounts are decimal strings,
// shipWindow is one "start--end" string, quantities carry their unit.
const item = (seq, asin, sku, qty) => ({
  itemSequenceNumber: seq, amazonProductIdentifier: asin, vendorProductIdentifier: sku,
  orderedQuantity: { amount: qty, unitOfMeasure: 'Cases', unitSize: 1 }, isBackOrderAllowed: false,
  netCost: { currencyCode: 'CAD', amount: '5.08' }
});
const order = (poNumber, state, items) => ({
  purchaseOrderNumber: poNumber, purchaseOrderState: state,
  orderDetails: {
    purchaseOrderDate: '2027-01-15T08:00:00Z', purchaseOrderStateChangedDate: '2027-01-16T08:00:00Z',
    purchaseOrderType: 'RegularOrder', paymentMethod: 'Invoice',
    buyingParty: { partyId: 'AMAZON' }, sellingParty: { partyId: '9ZMS5' }, shipToParty: { partyId: 'YYZ4' },
    shipWindow: '2027-01-22T08:00:00Z--2027-01-28T08:00:00Z', items
  }
});
const PAGE_1 = { payload: { pagination: { nextToken: 'page-2' }, orders: [
  order('71OEEW8K', 'Acknowledged', [item('1', 'B08D8XSSYS', 'AMZB02', 7), item('2', 'B08D8FTRMQ', 'AMZB04', 24)])
] } };
const PAGE_2 = { payload: { orders: [order('82PQRS9T', 'New', [item('1', 'B08D8XSSYS', 'AMZB02', 12)])] } };

const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
let forced = []; // responses to return before the normal ones (e.g. a 429)

function fakeAmazon(url, init) {
  const u = new URL(url);
  if (u.href === 'https://api.amazon.com/auth/o2/token') return json(200, { access_token: 'tok-1', expires_in: 3600 });
  if (forced.length) return forced.shift();
  expect(init.headers['x-amz-access-token']).toBe('tok-1');
  return json(200, u.searchParams.get('nextToken') === 'page-2' ? PAGE_2 : PAGE_1);
}
const calls = (part) => global.fetch.mock.calls.filter(([url]) => String(url).includes(part));
const recent = () => new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(); // one 7-day window

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  recipeId = (await pool.query("INSERT INTO recipes (name) VALUES ('Honey Almond') RETURNING id")).rows[0].id;
  Object.assign(config.amazon, { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh', retryBaseMs: 1 });
});

beforeEach(async () => {
  await pool.query('TRUNCATE amazon_po_items, amazon_purchase_orders, amazon_item_map, amazon_sync_log CASCADE');
  amazonClient.resetTokenCache();
  forced = [];
  global.fetch = jest.fn(async (url, init) => fakeAmazon(url, init));
});

afterAll(async () => { await pool.end(); });

test('sync reads both pages and stores POs and items as Amazon sent them', async () => {
  const counts = await syncPurchaseOrders(pool, { changedAfter: recent() });
  expect(counts).toEqual({ pos: 2, items: 3, unmapped_skus: ['AMZB02', 'AMZB04'] });

  const [first] = calls('/vendor/orders/v1/purchaseOrders');
  const q = new URL(first[0]).searchParams;
  expect(q.get('includeDetails')).toBe('true');
  expect(q.get('limit')).toBe('100');
  expect(q.get('changedAfter')).toBeTruthy();
  expect(calls('/vendor/orders/v1/purchaseOrders')).toHaveLength(2);

  const { rows: [po] } = await pool.query("SELECT * FROM amazon_purchase_orders WHERE po_number = '71OEEW8K'");
  expect(po).toMatchObject({ po_state: 'Acknowledged', selling_party_id: '9ZMS5', ship_to_party_id: 'YYZ4', payment_terms: 'Invoice' });
  expect(po.ship_window_start.toISOString()).toBe('2027-01-22T08:00:00.000Z');
  expect(po.ship_window_end.toISOString()).toBe('2027-01-28T08:00:00.000Z');

  const { rows: items } = await pool.query('SELECT * FROM amazon_po_items WHERE po_id = $1 ORDER BY item_seq', [po.id]);
  expect(items.map((i) => [i.vendor_sku, i.asin, i.ordered_qty, i.ordered_unit, Number(i.net_cost), i.currency])).toEqual([
    ['AMZB02', 'B08D8XSSYS', 7, 'Cases', 5.08, 'CAD'],
    ['AMZB04', 'B08D8FTRMQ', 24, 'Cases', 5.08, 'CAD']
  ]);

  const { rows: [log] } = await pool.query('SELECT ok, counts FROM amazon_sync_log');
  expect(log.ok).toBe(true);
  expect(log.counts.pos).toBe(2);
});

test('running the sync twice does not duplicate POs or items', async () => {
  await syncPurchaseOrders(pool, { changedAfter: recent() });
  await syncPurchaseOrders(pool, { changedAfter: recent() });
  const { rows: [n] } = await pool.query(
    'SELECT (SELECT COUNT(*)::int FROM amazon_purchase_orders) AS pos, (SELECT COUNT(*)::int FROM amazon_po_items) AS items'
  );
  expect(n).toEqual({ pos: 2, items: 3 });
});

test('a re-sync keeps item ids and deletes only the items Amazon no longer sends', async () => {
  await syncPurchaseOrders(pool, { changedAfter: recent() });
  const ids = async () => (await pool.query(
    "SELECT i.item_seq, i.id, i.ordered_qty FROM amazon_po_items i JOIN amazon_purchase_orders p ON p.id = i.po_id WHERE p.po_number = '71OEEW8K' ORDER BY i.item_seq"
  )).rows;
  const before = await ids();

  // Amazon now sends 71OEEW8K with item 1 only, quantity changed.
  forced = [json(200, { payload: { orders: [order('71OEEW8K', 'Acknowledged', [item('1', 'B08D8XSSYS', 'AMZB02', 5)])] } })];
  await syncPurchaseOrders(pool, { changedAfter: recent() });
  const after = await ids();
  expect(after).toEqual([{ item_seq: '1', id: before[0].id, ordered_qty: 5 }]);
});

test('a mapped SKU gets its recipe, format and unit; unmapped SKUs are reported', async () => {
  await pool.query(
    "INSERT INTO amazon_item_map (vendor_sku, asin, recipe_id, format, unit_type) VALUES ('AMZB02','B08D8XSSYS',$1,'575g','box')",
    [recipeId]
  );
  const counts = await syncPurchaseOrders(pool, { changedAfter: recent() });
  expect(counts.unmapped_skus).toEqual(['AMZB04']);

  const { rows } = await pool.query('SELECT vendor_sku, recipe_id, format, unit_type FROM amazon_po_items ORDER BY vendor_sku, item_seq');
  for (const r of rows.filter((x) => x.vendor_sku === 'AMZB02')) expect(r).toMatchObject({ recipe_id: recipeId, format: '575g', unit_type: 'box' });
  expect(rows.find((x) => x.vendor_sku === 'AMZB04').recipe_id).toBeNull();
});

test('the access token is fetched once and reused for every request', async () => {
  await syncPurchaseOrders(pool, { changedAfter: recent() });
  await syncPurchaseOrders(pool, { changedAfter: recent() });
  expect(calls('/vendor/orders/v1/purchaseOrders')).toHaveLength(4);
  expect(calls('api.amazon.com/auth/o2/token')).toHaveLength(1);
});

test('a 429 is retried and the sync still completes', async () => {
  forced = [json(429, { errors: [{ code: 'QuotaExceeded', message: 'You exceeded your quota' }] })];
  const counts = await syncPurchaseOrders(pool, { changedAfter: recent() });
  expect(counts.pos).toBe(2);
  expect(calls('/vendor/orders/v1/purchaseOrders')).toHaveLength(3);
});

test('an Amazon error stops the sync with its message and is logged', async () => {
  forced = [json(400, { errors: [{ code: 'InvalidInput', message: 'Bad date range' }] })];
  await expect(syncPurchaseOrders(pool, { changedAfter: recent() })).rejects.toThrow(/InvalidInput - Bad date range/);
  const { rows: [log] } = await pool.query('SELECT ok, error FROM amazon_sync_log');
  expect(log.ok).toBe(false);
  expect(log.error).toMatch(/Bad date range/);
});

test('routes: list, detail and item map (mapping applies to items already synced)', async () => {
  await syncPurchaseOrders(pool, { changedAfter: recent() });

  let res = await api().get('/api/amazon/purchase-orders?q=71OEE').set(auth(clerk));
  expect(res.status).toBe(200);
  expect(res.body).toHaveLength(1);
  expect(res.body[0]).toMatchObject({ po_number: '71OEEW8K', item_count: 2, all_mapped: false });

  res = await api().put('/api/amazon/item-map').set(auth(clerk)).send({});
  expect(res.status).toBe(403);
  res = await api().put('/api/amazon/item-map').set(auth(admin))
    .send({ vendor_sku: 'AMZB04', asin: 'B08D8FTRMQ', recipe_id: recipeId, format: '312g', unit_type: 'bag', units_per_case: 12 });
  expect(res.status).toBe(200);
  expect(res.body.applied).toBe(1);

  res = await api().get('/api/amazon/purchase-orders/71OEEW8K').set(auth(clerk));
  expect(res.status).toBe(200);
  expect(res.body.items.find((i) => i.vendor_sku === 'AMZB04')).toMatchObject({ recipe_name: 'Honey Almond', format: '312g', unit_type: 'bag' });

  expect((await api().get('/api/amazon/purchase-orders/NOPE').set(auth(clerk))).status).toBe(404);
  expect((await api().get('/api/amazon/purchase-orders?state=Open').set(auth(clerk))).status).toBe(400);
  const status = await api().get('/api/amazon/status').set(auth(clerk));
  expect(status.body).toMatchObject({ configured: true, counts: { pos: 2, items: 3 } });
});

test('POST /sync answers 400 when the Amazon keys are not set', async () => {
  const saved = { ...config.amazon };
  Object.assign(config.amazon, { clientId: '', clientSecret: '', refreshToken: '' });
  try {
    const res = await api().post('/api/amazon/sync').set(auth(clerk)).send({});
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Amazon API keys are not set');
    expect(global.fetch).not.toHaveBeenCalled();
  } finally {
    Object.assign(config.amazon, saved);
  }
});
