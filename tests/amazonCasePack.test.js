// Amazon case pack (auto-pack), tracking per carton, delivery dates, carrier SCAC, AMZNCC carton IDs, label.
const { api, pool, resetDb, userToken } = require('./helpers');
const { bestBeforeFor } = require('../utils/bestBefore');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let clerk;
const ids = {};
const dayOffset = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const UPC = '036000291452'; // valid UPC-A check digit

async function bagBatch(number, recipeId, date, boxes, bags) {
  const { rows: [b] } = await pool.query(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status, packaged_at)
     VALUES ($1,$2,$3,$4,2,'Released',NOW()) RETURNING id`, [number, recipeId, date, bestBeforeFor(date)]
  );
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, bags_575g) VALUES ($1,$2,$3)', [b.id, boxes, bags]);
  return b.id;
}
async function po(number, items) {
  const { rows: [p] } = await pool.query(
    `INSERT INTO amazon_purchase_orders (po_number, po_state, ship_to_party_id, selling_party_id, raw)
     VALUES ($1,'Acknowledged','YYZ4','9ZMS5','{}') RETURNING id`, [number]
  );
  const out = {};
  for (const [seq, sku, qty] of items) {
    const { rows: [m] } = await pool.query('SELECT recipe_id, format, unit_type FROM amazon_item_map WHERE vendor_sku = $1', [sku]);
    const { rows: [i] } = await pool.query(
      `INSERT INTO amazon_po_items (po_id, item_seq, vendor_sku, ordered_qty, ordered_unit, ordered_unit_size, recipe_id, format, unit_type, raw)
       VALUES ($1,$2,$3,$4,'Eaches',1,$5,$6,$7,'{}') RETURNING id`, [p.id, seq, sku, qty, m.recipe_id, m.format, m.unit_type]
    );
    out[seq] = i.id;
  }
  return out;
}
const mapSku = (body) => api().put('/api/amazon/item-map').set(auth(admin)).send({ format: '575g', unit_type: 'bag', ...body });
const settings = (body) => api().put('/api/amazon/settings').set(auth(admin)).send(body);
const header = (id, body) => api().put(`/api/amazon/shipments/${id}`).set(auth(clerk)).send(body);
const post = (id, path) => api().post(`/api/amazon/shipments/${id}/${path}`).set(auth(clerk)).send({});
const tracking = (id, body) => api().put(`/api/amazon/shipments/${id}/tracking`).set(auth(clerk)).send(body);
const preview = async (id) => (await api().get(`/api/amazon/shipments/${id}/asn-preview`).set(auth(clerk))).body;
const plan = (s) => s.cartons.map((c) => [c.carton_number, c.items.map((l) => `${l.lot_number}:${l.quantity}`).join('+')]);

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  const recipe = async (name) => (await pool.query('INSERT INTO recipes (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  ids.honey = await recipe('Honey Almond');
  ids.cocoa = await recipe('Cocoa');
  ids.maple = await recipe('Maple');
  await bagBatch('H-0901', ids.honey, '2026-09-01', 0, 20);
  await bagBatch('H-1001', ids.honey, '2026-10-01', 2, 0); // 24 bags in 2 boxes
  await bagBatch('C-0901', ids.cocoa, '2026-09-01', 0, 5);
  await bagBatch('M-0901', ids.maple, '2026-09-01', 0, 12);
});

afterAll(async () => { await pool.end(); });

test('item map: UPC is 12 digits with a valid check digit; units per case defaults to 12', async () => {
  expect((await mapSku({ vendor_sku: 'AMZB04', recipe_id: ids.honey, upc: '03600029145' })).status).toBe(400);
  const bad = await mapSku({ vendor_sku: 'AMZB04', recipe_id: ids.honey, upc: '036000291453' });
  expect(bad.status).toBe(400);
  expect(JSON.stringify(bad.body.details)).toMatch(/check digit/);

  const res = await mapSku({ vendor_sku: 'AMZB04', recipe_id: ids.honey, upc: UPC });
  expect(res.status).toBe(200);
  expect(res.body.mapping).toMatchObject({ upc: UPC, units_per_case: 12 });
  expect((await mapSku({ vendor_sku: 'AMZC05', recipe_id: ids.cocoa, units_per_case: null })).body.mapping.units_per_case).toBe(12);
  await mapSku({ vendor_sku: 'AMZM01', recipe_id: ids.maple, units_per_case: 6 });
  const list = await api().get('/api/amazon/item-map').set(auth(admin));
  expect(list.body.map((m) => [m.vendor_sku, m.upc, m.units_per_case])).toEqual([['AMZB04', UPC, 12], ['AMZC05', null, 12], ['AMZM01', null, 6]]);

  ids.po1 = await po('CP1PO', [['1', 'AMZB04', 30], ['2', 'AMZC05', 6]]);
  ids.po2 = await po('CP2PO', [['1', 'AMZM01', 12]]);
  const detail = await api().get('/api/amazon/purchase-orders/CP1PO').set(auth(clerk));
  expect(detail.body.items[0]).toMatchObject({ upc: UPC, units_per_case: 12 });
});

test('auto-pack: full cartons of 12 and one partial, oldest batch first, split only when a batch runs out', async () => {
  ids.ship = (await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['CP1PO'] })).body.id;
  const res = await post(ids.ship, 'auto-pack');
  expect(res.status).toBe(200);
  // 30 honey bags: 12 + 12 + 6; H-0901 has 20, so carton 2 takes 8 from it and 4 from H-1001. Cocoa: 5 of 6 in stock.
  expect(plan(res.body)).toEqual([[1, 'H-0901:12'], [2, 'H-0901:8+H-1001:4'], [3, 'H-1001:6'], [4, 'C-0901:5']]);
  expect(res.body.auto_pack.notes).toEqual([
    'Carton 2 (PO CP1PO item 1 (AMZB04)) is split across batches H-0901 (8) + H-1001 (4): batch H-0901 had too little left for a whole carton',
    'PO CP1PO item 2 (AMZC05): 1 not packed, no released stock left'
  ]);
  expect(res.body.cartons[0].items[0]).toMatchObject({ expiry_date: '2027-09-27', expiry_source: 'best_before', upc: UPC });
  expect(res.body.items.find((i) => i.id === ids.po1['1'])).toMatchObject({ upc: UPC, units_per_case: 12, remaining: 0 });

  // Auto-pack again gives the same plan (it replaces, it does not add).
  expect(plan((await post(ids.ship, 'auto-pack')).body)).toHaveLength(4);
});

test('estimated delivery = ship date + the FC transit days, unless typed in', async () => {
  expect((await settings({ fc_transit_days: [{ fc_code: 'YYZ4', days: 3 }, { fc_code: 'yyz4', days: 2 }] })).status).toBe(400);
  const saved = await settings({ fc_transit_days: [{ fc_code: 'yyz4', days: 3 }], gs1_company_prefix: '0614141', amazon_ship_from_party_id: 'NMWH1' });
  expect(saved.body).toMatchObject({ fc_transit_days: [{ fc_code: 'YYZ4', days: 3 }], amazon_carton_id_type: 'SSCC', po_fc_codes: ['YYZ4'] });

  let res = await header(ids.ship, { requested_pickup_date: dayOffset(-5) });
  expect(res.body).toMatchObject({ estimated_delivery_date: dayOffset(-2), carrier_scac: 'UPSN', carton_id_type: 'SSCC', fc_transit_days: 3 });
  res = await header(ids.ship, { requested_pickup_date: dayOffset(-4) });
  expect(res.body.estimated_delivery_date).toBe(dayOffset(-1)); // still the default: it follows
  res = await header(ids.ship, { estimated_delivery_date: dayOffset(0) });
  res = await header(ids.ship, { requested_pickup_date: dayOffset(-3) });
  expect(res.body.estimated_delivery_date).toBe(dayOffset(0)); // typed in: kept
  expect((await header(ids.ship, { carrier_scac: 'U1' })).status).toBe(400);
  expect((await header(ids.ship, { carrier_scac: 'upsn', invoice_number: '1529', estimated_weight_lbs: 69.5 })).body.carrier_scac).toBe('UPSN');
});

test('tracking numbers per carton: bulk in ready or later, unique, normalised', async () => {
  expect((await tracking(ids.ship, [{ carton_number: 1, tracking_number: '1Z999AA10123456784' }])).status).toBe(409); // draft
  expect((await post(ids.ship, 'ready')).status).toBe(200);
  expect((await post(ids.ship, 'auto-pack')).status).toBe(409);

  expect((await tracking(ids.ship, [{ carton_number: 9, tracking_number: '1Z999AA10123456784' }])).status).toBe(400);
  expect((await tracking(ids.ship, [{ carton_number: 1, tracking_number: '1Z-99' }])).status).toBe(400);
  const dup = await tracking(ids.ship, [{ carton_number: 1, tracking_number: '1Z999AA10123456784' }, { carton_number: 2, tracking_number: '1z999aa10123456784' }]);
  expect(dup.status).toBe(400);
  expect(dup.body.error).toMatch(/1Z999AA10123456784 is on more than one carton/);

  const res = await tracking(ids.ship, [1, 2, 3, 4].map((n) => ({ carton_number: n, tracking_number: `1z 999 aa1 012345678${n}` })));
  expect(res.status).toBe(200);
  expect(res.body.cartons.map((c) => c.tracking_number)).toEqual([1, 2, 3, 4].map((n) => `1Z999AA1012345678${n}`));

  // PUT /cartons in ready may change a tracking number too (contents unchanged); a field left out is kept.
  const cartons = res.body.cartons.map((c) => ({
    carton_number: c.carton_number, weight_kg: 7.5,
    items: c.items.map((l) => ({ po_item_id: l.po_item_id, batch_id: l.batch_id, quantity: l.quantity }))
  }));
  cartons[3].tracking_number = '1Z999AA10123456790';
  const put = await api().put(`/api/amazon/shipments/${ids.ship}/cartons`).set(auth(clerk)).send({ cartons });
  expect(put.status).toBe(200);
  expect(put.body.cartons.map((c) => c.tracking_number)).toEqual(['1Z999AA10123456781', '1Z999AA10123456782', '1Z999AA10123456783', '1Z999AA10123456790']);
});

test('ASN: carrier, PRO, BOL, dates, tracking per carton, single-SKU structure', async () => {
  const { body, problems } = await preview(ids.ship);
  expect(problems).toEqual([]);
  const [sc] = body.shipmentConfirmations;
  expect(sc).toMatchObject({
    shipmentType: 'SmallParcel',
    shipmentStructure: 'LooseStandardCase',
    shippedDate: `${dayOffset(-3)}T12:00:00.000Z`,
    estimatedDeliveryDate: `${dayOffset(0)}T12:00:00Z`,
    transportationDetails: { carrierScac: 'UPSN', carrierShipmentReferenceNumber: '1Z999AA10123456781', transportationMode: 'Road', billOfLadingNumber: '1529' },
    shipmentMeasurements: { grossShipmentWeight: { unitOfMeasure: 'Lb', value: '69.5' }, cartonCount: 4 }
  });
  expect(sc.cartons.map((c) => [c.cartonSequenceNumber, c.trackingNumber, c.cartonIdentifiers[0].containerIdentificationType]))
    .toEqual([['001', '1Z999AA10123456781', 'SSCC'], ['002', '1Z999AA10123456782', 'SSCC'], ['003', '1Z999AA10123456783', 'SSCC'], ['004', '1Z999AA10123456790', 'SSCC']]);

  await tracking(ids.ship, [{ carton_number: 1, tracking_number: null }]);
  expect((await preview(ids.ship)).problems).toEqual([
    'Amazon needs the carrier reference (PRO) number: enter the tracking number of carton 1',
    'Carton 1 has no tracking number: small parcel ASNs need one per carton'
  ]);
  await tracking(ids.ship, [{ carton_number: 1, tracking_number: '1Z999AA10123456781' }]);
  await header(ids.ship, { estimated_delivery_date: dayOffset(-4) });
  expect((await preview(ids.ship)).problems).toEqual([`The estimated delivery date ${dayOffset(-4)} is before the pickup date ${dayOffset(-3)}`]);
  await header(ids.ship, { estimated_delivery_date: dayOffset(0) });
});

test('label: like Amazon\'s, with UPC, Qty, PO Code 39, Carton# X of Y, tracking and the SSCC', async () => {
  const res = await api().get(`/api/amazon/shipments/${ids.ship}/labels`).set(auth(clerk));
  expect(res.status).toBe(200);
  expect(res.text.match(/<section class="label">/g)).toHaveLength(4);
  expect(res.text).toContain('aria-label="Code 39 CP1PO"');
  expect(res.text).toContain('1 of 4');
  expect(res.text).toContain('4 of 4');
  expect(res.text).toContain(UPC);
  expect(res.text).toContain('>Qty<');
  expect(res.text).toContain('1Z999AA10123456781');
  expect(res.text).toMatch(/\(00\) 00614141\d{10}/);
});

test('AMZNCC: no SSCC on ready; Amazon carton IDs typed or imported, validated and sent as AMZNCC', async () => {
  expect((await settings({ amazon_carton_id_type: 'GTIN' })).status).toBe(400);
  expect((await settings({ amazon_carton_id_type: 'AMZNCC' })).body.amazon_carton_id_type).toBe('AMZNCC');
  ids.ship2 = (await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['CP2PO'] })).body.id;
  expect(plan((await post(ids.ship2, 'auto-pack')).body)).toEqual([[1, 'M-0901:6'], [2, 'M-0901:6']]); // units_per_case 6
  await header(ids.ship2, { requested_pickup_date: dayOffset(-1), mode: 'SP' });
  const ready = await post(ids.ship2, 'ready');
  expect(ready.body.carton_id_type).toBe('AMZNCC');
  expect(ready.status).toBe(200);
  expect(ready.body.cartons.map((c) => c.sscc)).toEqual([null, null]);

  expect((await preview(ids.ship2)).problems).toEqual(expect.arrayContaining([
    'Carton 1 has no Amazon carton ID (AMZNCC): type or import it from Amazon\'s labels'
  ]));
  expect((await tracking(ids.ship2, [{ carton_number: 1, amazon_carton_id: '106141410000000014' }])).status).toBe(400);
  const res = await tracking(ids.ship2, [
    { carton_number: 1, amazon_carton_id: 'amzncc0001', tracking_number: '1Z999AA10000000001' },
    { carton_number: 2, amazon_carton_id: 'AMZNCC0002', tracking_number: '1Z999AA10000000002' }
  ]);
  expect(res.body.cartons.map((c) => c.amazon_carton_id)).toEqual(['AMZNCC0001', 'AMZNCC0002']);
  // An Amazon carton ID belongs to one carton, across shipments too.
  const taken = await tracking(ids.ship, [{ carton_number: 1, amazon_carton_id: 'AMZNCC0001' }]);
  expect(taken.status).toBe(409);

  const { body, problems } = await preview(ids.ship2);
  expect(problems).toEqual([]);
  expect(body.shipmentConfirmations[0].cartons[1].cartonIdentifiers).toEqual([{ containerIdentificationType: 'AMZNCC', containerIdentificationNumber: 'AMZNCC0002' }]);
  const labels = await api().get(`/api/amazon/shipments/${ids.ship2}/labels`).set(auth(clerk));
  expect(labels.status).toBe(200);
  expect(labels.text).toContain('aria-label="Carton ID AMZNCC0001"');
  // Back to SSCC: the first shipment's SSCCs are what counts again.
  await settings({ amazon_carton_id_type: 'SSCC' });
  expect((await preview(ids.ship)).problems).toEqual([]);
});
