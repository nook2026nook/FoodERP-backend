// Amazon ASN (submitShipmentConfirmations + getTransaction). fetch is mocked: no network, no real keys.
const { api, pool, resetDb, userToken } = require('./helpers');
const config = require('../config');
const amazonClient = require('../utils/amazonClient');
const { validateAsn } = require('../utils/amazonAsn');
const { bestBeforeFor } = require('../utils/bestBefore');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let clerk;
const ids = {};
const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

// Required fields and enums copied from the official model:
// selling-partner-api-models/models/vendor-shipments-api-model/vendorShipments.json (definitions).
const MODEL = {
  ShipmentConfirmation: ['sellingParty', 'shipFromParty', 'shipToParty', 'shipmentConfirmationDate', 'shipmentConfirmationType', 'shipmentIdentifier', 'shippedItems'],
  PartyIdentification: ['partyId'],
  Item: ['itemSequenceNumber', 'shippedQuantity'],
  ItemQuantity: ['amount', 'unitOfMeasure'],
  Carton: ['cartonSequenceNumber', 'items'],
  ContainerIdentification: ['containerIdentificationNumber', 'containerIdentificationType'],
  ContainerItem: ['itemReference', 'shippedQuantity'],
  Weight: ['unitOfMeasure', 'value'],
  Dimensions: ['height', 'length', 'unitOfMeasure', 'width']
};
const ENUMS = {
  shipmentConfirmationType: ['Original', 'Replace'],
  shipmentType: ['TruckLoad', 'LessThanTruckLoad', 'SmallParcel'],
  shipmentStructure: ['PalletizedAssortmentCase', 'LooseAssortmentCase', 'PalletOfItems', 'PalletizedStandardCase', 'LooseStandardCase', 'MasterPallet', 'MasterCase'],
  containerIdentificationType: ['SSCC', 'AMZNCC', 'GTIN', 'BPS', 'CID'],
  quantityUnit: ['Cases', 'Eaches'],
  weightUnit: ['G', 'Kg', 'Oz', 'Lb'],
  dimensionUnit: ['In', 'Ft', 'Meter', 'Yard'],
  transportationMode: ['Road', 'Air', 'Ocean']
};
const DECIMAL = /^-?(0|([1-9]\d*))(\.\d+)?([eE][+-]?\d+)?$/; // the model's Decimal pattern
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const hasAll = (obj, def) => expect(Object.keys(obj)).toEqual(expect.arrayContaining(MODEL[def]));

function checkAgainstModel(body) {
  expect(Object.keys(body)).toEqual(['shipmentConfirmations']);
  for (const sc of body.shipmentConfirmations) {
    hasAll(sc, 'ShipmentConfirmation');
    for (const p of ['sellingParty', 'shipFromParty', 'shipToParty']) hasAll(sc[p], 'PartyIdentification');
    expect(ENUMS.shipmentConfirmationType).toContain(sc.shipmentConfirmationType);
    expect(ENUMS.shipmentType).toContain(sc.shipmentType);
    expect(ENUMS.shipmentStructure).toContain(sc.shipmentStructure);
    expect(sc.shipmentConfirmationDate).toMatch(ISO);
    expect(sc.shippedDate).toMatch(ISO);
    if (sc.estimatedDeliveryDate) expect(sc.estimatedDeliveryDate).toMatch(ISO);
    expect(sc.transportationDetails.carrierScac).toMatch(/^[A-Z]{2,4}$/);
    expect(ENUMS.transportationMode).toContain(sc.transportationDetails.transportationMode);
    expect(Number.isInteger(sc.shipmentMeasurements.cartonCount)).toBe(true);
    const quantity = (q) => {
      hasAll(q, 'ItemQuantity');
      expect(Number.isInteger(q.amount)).toBe(true);
      expect(ENUMS.quantityUnit).toContain(q.unitOfMeasure);
      expect(Number.isInteger(q.unitSize)).toBe(true);
    };
    const seqs = sc.shippedItems.map((i) => { hasAll(i, 'Item'); quantity(i.shippedQuantity); return i.itemSequenceNumber; });
    for (const c of sc.cartons) {
      hasAll(c, 'Carton');
      if (sc.shipmentType === 'SmallParcel') expect(typeof c.trackingNumber).toBe('string'); // required for small parcel
      c.cartonIdentifiers.forEach((ci) => { hasAll(ci, 'ContainerIdentification'); expect(ENUMS.containerIdentificationType).toContain(ci.containerIdentificationType); });
      if (c.weight) { hasAll(c.weight, 'Weight'); expect(ENUMS.weightUnit).toContain(c.weight.unitOfMeasure); expect(c.weight.value).toMatch(DECIMAL); }
      if (c.dimensions) {
        hasAll(c.dimensions, 'Dimensions');
        expect(ENUMS.dimensionUnit).toContain(c.dimensions.unitOfMeasure);
        for (const k of ['length', 'width', 'height']) expect(c.dimensions[k]).toMatch(DECIMAL);
      }
      for (const it of c.items) {
        hasAll(it, 'ContainerItem');
        quantity(it.shippedQuantity);
        expect(seqs).toContain(it.itemReference); // refers to shippedItems[].itemSequenceNumber
        if (it.itemDetails.expiry) expect(it.itemDetails.expiry.expiryDate).toMatch(ISO);
      }
    }
  }
}

// --- fake Amazon ---------------------------------------------------------------------------
const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
let txStatus = 'Processing';
let txErrors;
let txCount = 0;
function fakeAmazon(url, init) {
  const u = new URL(url);
  if (u.href === 'https://api.amazon.com/auth/o2/token') return json(200, { access_token: 'tok-1', expires_in: 3600 });
  expect(init.headers['x-amz-access-token']).toBe('tok-1');
  if (init.method === 'POST' && u.pathname === '/vendor/shipping/v1/shipmentConfirmations') {
    txCount += 1;
    return json(202, { payload: { transactionId: `tx-${txCount}` } });
  }
  const m = u.pathname.match(/^\/vendor\/transactions\/v1\/transactions\/(.+)$/);
  if (init.method === 'GET' && m) {
    return json(200, { payload: { transactionStatus: { transactionId: m[1], status: txStatus, ...(txErrors ? { errors: txErrors } : {}) } } });
  }
  return json(404, { errors: [{ code: 'NotFound', message: u.pathname }] });
}
const posts = () => global.fetch.mock.calls.filter(([url, init]) => String(url).includes('shipmentConfirmations') && init.method === 'POST');
const sentBody = (n) => JSON.parse(posts()[n][1].body);

// --- fixtures ---------------------------------------------------------------------------------
async function packedBatch(number, recipeId, date, boxes, bags) {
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
  for (const [seq, asin, sku, qty, unit, size] of items) {
    const { rows: [m] } = await pool.query('SELECT recipe_id, format, unit_type FROM amazon_item_map WHERE vendor_sku = $1', [sku]);
    const { rows: [i] } = await pool.query(
      `INSERT INTO amazon_po_items (po_id, item_seq, asin, vendor_sku, ordered_qty, ordered_unit, ordered_unit_size, recipe_id, format, unit_type, raw)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'{}') RETURNING id`,
      [p.id, seq, asin, sku, qty, unit, size, m.recipe_id, m.format, m.unit_type]
    );
    out[seq] = i.id;
  }
  return out;
}
const post = (path, token = clerk) => api().post(`/api/amazon/shipments/${ids.ship}/${path}`).set(auth(token)).send({});
const settings = (body) => api().put('/api/amazon/settings').set(auth(admin)).send(body);
const plan = (weight = 12.5) => [
  { carton_number: 1, weight_kg: weight, length_cm: 40, width_cm: 30, height_cm: 25,
    items: [{ po_item_id: ids.po1['1'], batch_id: ids.b1, quantity: 2 }] },
  { carton_number: 2, weight_kg: 9.25,
    items: [{ po_item_id: ids.po1['1'], batch_id: ids.b2, quantity: 1 }, { po_item_id: ids.po2['1'], batch_id: ids.b1, quantity: 10 }] }
];

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  const honey = (await pool.query("INSERT INTO recipes (name) VALUES ('Honey Almond') RETURNING id")).rows[0].id;
  ids.b1 = await packedBatch('B-0901', honey, '2026-09-01', 20, 30); // cases of 2 bags ship as single bags
  ids.b2 = await packedBatch('B-1001', honey, '2026-10-01', 10, 10);
  await pool.query(`INSERT INTO amazon_item_map (vendor_sku, recipe_id, format, unit_type) VALUES ('AMZB02', $1, '575g', 'box'), ('AMZB04', $1, '575g', 'bag')`, [honey]);
  // PO1 orders cases of 2 boxes; PO2 orders single bags.
  ids.po1 = await po('71OEEW8K', [['1', 'B08D8XSSYS', 'AMZB02', 3, 'Cases', 2]]);
  ids.po2 = await po('82PQRS9T', [['1', 'B08D8FTRMQ', 'AMZB04', 10, 'Eaches', 1]]);
  Object.assign(config.amazon, { clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh', retryBaseMs: 1 });

  const created = await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['71OEEW8K', '82PQRS9T'] });
  ids.ship = created.body.id;
  await api().put(`/api/amazon/shipments/${ids.ship}`).set(auth(clerk)).send({ requested_pickup_date: yesterday, mode: 'SP', arn: '1234567890' });
  expect((await api().put(`/api/amazon/shipments/${ids.ship}/cartons`).set(auth(clerk)).send({ cartons: plan() })).status).toBe(200);
});

beforeEach(() => {
  amazonClient.resetTokenCache();
  global.fetch = jest.fn(async (url, init) => fakeAmazon(url, init));
});

afterAll(async () => { await pool.end(); });

test('validation names every missing SSCC, lot, expiry, party and over-limit quantity', () => {
  const s = {
    requested_pickup_date: '2999-01-01', pos: [{ selling_party_id: 'A1' }, { selling_party_id: 'B2' }],
    cartons: [{ carton_number: 1, sscc: null, items: [{ po_number: 'P1', item_seq: '1', lot_number: null, expiry_date: null }] },
      { carton_number: 2, sscc: '106141410000000090', items: [] }],
    items: [{ po_number: 'P1', item_seq: '1', planned: 5, limit: 3, in_other_shipments: 0, remaining: -2, ordered_unit: 'Cases' }]
  };
  expect(validateAsn(s, {})).toEqual([
    'Set the Amazon ship-from party ID (your warehouse ID at Amazon) in Amazon settings',
    'Set the Amazon selling party ID (vendor code) in Amazon settings: the POs do not show a single one',
    'The pickup date 2999-01-01 is in the future: send the ASN once the shipment has left',
    'Set the carrier SCAC (UPS: UPSN)',
    'Amazon needs the carrier reference (PRO) number: enter the tracking number of carton 1',
    'Carton 1 has no SSCC: mark the shipment ready to assign one',
    'Carton 1 has no tracking number: small parcel ASNs need one per carton',
    'Carton 1, PO P1 item 1 has no lot number',
    'Carton 1, PO P1 item 1 has no expiry date',
    'Carton 2 has an invalid SSCC (106141410000000090)',
    'Carton 2 has no tracking number: small parcel ASNs need one per carton',
    'PO P1 item 1: 5 shipped but only 3 left on the PO'
  ]);
  expect(validateAsn({ ...s, mode: 'LTL', carrier_scac: 'ODFL' }, {})).toContain('LTL shipments need a BOL number: set the shipment reference (invoice #)');
  expect(validateAsn({ ...s, requested_pickup_date: null }, {})).toContain('Set the pickup date: Amazon needs the shipped date');
});

test('a draft cannot be submitted; the preview says why and sends nothing', async () => {
  const preview = await api().get(`/api/amazon/shipments/${ids.ship}/asn-preview`).set(auth(clerk));
  expect(preview.status).toBe(200);
  expect(preview.body.problems).toEqual(expect.arrayContaining([
    'Set the Amazon ship-from party ID (your warehouse ID at Amazon) in Amazon settings',
    'Carton 1 has no SSCC: mark the shipment ready to assign one'
  ]));
  const res = await post('submit-asn');
  expect(res.status).toBe(409);
  expect(res.body.error).toMatch(/Cannot submit the ASN: the shipment is draft/);

  expect((await settings({ amazon_ship_from_party_id: 'bad id!' })).status).toBe(400);
  const saved = await settings({ gs1_company_prefix: '0614141', amazon_ship_from_party_id: 'NMWH1' });
  expect(saved.body).toMatchObject({ amazon_ship_from_party_id: 'NMWH1', amazon_selling_party_id: null, po_selling_party_ids: ['9ZMS5'] });
  expect((await post('ready')).status).toBe(200);
  expect(global.fetch).not.toHaveBeenCalled();
});

test('the preview of a ready shipment follows the model', async () => {
  expect((await api().get(`/api/amazon/shipments/${ids.ship}/asn-preview`).set(auth(clerk))).body.problems)
    .toContain('Carton 1 has no tracking number: small parcel ASNs need one per carton');
  await api().put(`/api/amazon/shipments/${ids.ship}/tracking`).set(auth(clerk))
    .send([{ carton_number: 1, tracking_number: '1Z999AA10123456784' }, { carton_number: 2, tracking_number: '1Z999AA10123456795' }]);
  await api().put(`/api/amazon/shipments/${ids.ship}`).set(auth(clerk)).send({ invoice_number: '1529' });
  const res = await api().get(`/api/amazon/shipments/${ids.ship}/asn-preview`).set(auth(clerk));
  if (process.env.PRINT_ASN) console.log(JSON.stringify(res.body.body, null, 2));
  expect(res.body.problems).toEqual([]);
  checkAgainstModel(res.body.body);
  const [sc] = res.body.body.shipmentConfirmations;
  const { rows: cartons } = await pool.query('SELECT sscc FROM amazon_cartons WHERE amazon_shipment_id = $1 ORDER BY carton_number', [ids.ship]);
  expect(sc).toMatchObject({
    shipmentIdentifier: `NM-${ids.ship.slice(0, 8).toUpperCase()}`,
    shipmentConfirmationType: 'Original',
    shipmentType: 'SmallParcel',
    shipmentStructure: 'LooseAssortmentCase',
    amazonReferenceNumber: '1234567890',
    shippedDate: `${yesterday}T12:00:00.000Z`,
    transportationDetails: { carrierScac: 'UPSN', carrierShipmentReferenceNumber: '1Z999AA10123456784', transportationMode: 'Road', billOfLadingNumber: '1529' },
    shipmentMeasurements: { cartonCount: 2 },
    sellingParty: { partyId: '9ZMS5' },
    shipFromParty: { partyId: 'NMWH1' },
    shipToParty: { partyId: 'YYZ4' },
    shippedItems: [
      { itemSequenceNumber: '001', amazonProductIdentifier: 'B08D8XSSYS', vendorProductIdentifier: 'AMZB02',
        shippedQuantity: { amount: 3, unitOfMeasure: 'Cases', unitSize: 2 }, itemDetails: { purchaseOrderNumber: '71OEEW8K' } },
      { itemSequenceNumber: '002', amazonProductIdentifier: 'B08D8FTRMQ', vendorProductIdentifier: 'AMZB04',
        shippedQuantity: { amount: 10, unitOfMeasure: 'Eaches', unitSize: 1 }, itemDetails: { purchaseOrderNumber: '82PQRS9T' } }
    ],
    cartons: [
      { cartonIdentifiers: [{ containerIdentificationType: 'SSCC', containerIdentificationNumber: cartons[0].sscc }],
        cartonSequenceNumber: '001',
        trackingNumber: '1Z999AA10123456784',
        dimensions: { length: '0.4', width: '0.3', height: '0.25', unitOfMeasure: 'Meter' },
        weight: { unitOfMeasure: 'Kg', value: '12.5' },
        items: [{ itemReference: '001', shippedQuantity: { amount: 2, unitOfMeasure: 'Cases', unitSize: 2 },
          itemDetails: { purchaseOrderNumber: '71OEEW8K', lotNumber: 'B-0901', expiry: { expiryDate: '2027-09-27T00:00:00Z' } } }] },
      { cartonIdentifiers: [{ containerIdentificationType: 'SSCC', containerIdentificationNumber: cartons[1].sscc }],
        cartonSequenceNumber: '002',
        trackingNumber: '1Z999AA10123456795',
        weight: { unitOfMeasure: 'Kg', value: '9.25' },
        items: [
          { itemReference: '001', shippedQuantity: { amount: 1, unitOfMeasure: 'Cases', unitSize: 2 },
            itemDetails: { purchaseOrderNumber: '71OEEW8K', lotNumber: 'B-1001', expiry: { expiryDate: '2027-10-27T00:00:00Z' } } },
          { itemReference: '002', shippedQuantity: { amount: 10, unitOfMeasure: 'Eaches', unitSize: 1 },
            itemDetails: { purchaseOrderNumber: '82PQRS9T', lotNumber: 'B-0901', expiry: { expiryDate: '2027-09-27T00:00:00Z' } } }
        ] }
    ]
  });
  expect(sc.cartons[1].dimensions).toBeUndefined(); // no dimensions entered: left out, not sent empty
});

test('submit stores the transaction id and the exact JSON sent; no double submit, no stock reversal', async () => {
  const res = await post('submit-asn');
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ status: 'asn_submitted', asn_transaction_id: 'tx-1', asn_result: { transactionId: 'tx-1', type: 'Original' } });
  expect(posts()).toHaveLength(1);
  const { rows: [s] } = await pool.query('SELECT asn_payload, asn_submitted_at FROM amazon_shipments WHERE id = $1', [ids.ship]);
  expect(s.asn_payload).toEqual(sentBody(0));
  expect(s.asn_submitted_at).toBeTruthy();
  checkAgainstModel(s.asn_payload);

  const again = await post('submit-asn');
  expect(again.status).toBe(409);
  expect(again.body.error).toMatch(/the shipment is asn_submitted/);
  expect(posts()).toHaveLength(1);
  expect((await post('draft')).status).toBe(409);
  expect((await post('cancel')).status).toBe(409);
  expect((await post('check-asn', admin)).status).toBe(200); // Processing
});

test('check-asn: Processing keeps the status, Failure rejects with Amazon\'s messages', async () => {
  txStatus = 'Processing';
  let res = await post('check-asn');
  expect(res.body).toMatchObject({ status: 'asn_submitted', asn_result: { transactionStatus: 'Processing' } });
  const [url] = global.fetch.mock.calls.find(([u]) => String(u).includes('/transactions/'));
  expect(new URL(url).pathname).toBe('/vendor/transactions/v1/transactions/tx-1');

  txStatus = 'Failure';
  txErrors = [{ code: 'InvalidInput', message: 'Invalid ARN', details: 'amazonReferenceNumber' }, { code: 'InvalidInput', message: 'Bad weight' }];
  res = await post('check-asn');
  expect(res.body).toMatchObject({ status: 'asn_rejected', asn_status_message: 'InvalidInput: Invalid ARN (amazonReferenceNumber)\nInvalidInput: Bad weight' });
  expect((await post('check-asn')).status).toBe(409);
});

test('after a rejection: reopen, fix the header and carton weight (not the contents), resubmit as Replace', async () => {
  const stockBefore = (await pool.query("SELECT SUM(boxes_on_hand)::int AS n FROM batch_finished_stock WHERE format = '575g'")).rows[0].n;
  expect((await post('draft')).status).toBe(409); // rejected is not ready: stock stays shipped
  expect((await post('reopen')).status).toBe(200);
  expect((await post('draft')).body.error).toMatch(/an ASN was already sent to Amazon/);

  await api().put(`/api/amazon/shipments/${ids.ship}`).set(auth(clerk)).send({ arn: '9876543210' });
  const cartons = (list) => api().put(`/api/amazon/shipments/${ids.ship}/cartons`).set(auth(clerk)).send({ cartons: list });
  const changed = plan(13);
  changed[1].items[1].quantity = 9;
  expect((await cartons(changed)).body.error).toMatch(/only carton weights, dimensions, tracking numbers and Amazon carton IDs can change/);
  const fixed = await cartons(plan(13));
  expect(fixed.status).toBe(200);
  expect(Number(fixed.body.cartons[0].weight_kg)).toBe(13);
  expect(fixed.body.cartons[0].sscc).toBeTruthy();
  expect((await pool.query("SELECT SUM(boxes_on_hand)::int AS n FROM batch_finished_stock WHERE format = '575g'")).rows[0].n).toBe(stockBefore);

  const res = await post('submit-asn');
  expect(res.body).toMatchObject({ status: 'asn_submitted', asn_transaction_id: 'tx-2', asn_result: { type: 'Replace' } });
  const replace = sentBody(0).shipmentConfirmations[0];
  expect(replace).toMatchObject({ shipmentConfirmationType: 'Replace', shipmentIdentifier: `NM-${ids.ship.slice(0, 8).toUpperCase()}`, amazonReferenceNumber: '9876543210' });
  expect(replace.cartons[0].weight.value).toBe('13');

  txStatus = 'Success';
  txErrors = undefined;
  const ok = await post('check-asn');
  expect(ok.body).toMatchObject({ status: 'asn_accepted', asn_status_message: null });
  const { rows: [{ n }] } = await pool.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE action LIKE 'AMAZON_ASN_%'");
  expect(n).toBeGreaterThanOrEqual(6);
  // Labels can still be printed once the ASN is accepted.
  expect((await api().get(`/api/amazon/shipments/${ids.ship}/labels`).set(auth(clerk))).status).toBe(200);
});
