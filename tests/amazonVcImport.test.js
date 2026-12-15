// Amazon file mode: connection mode and the Vendor Central shipment details import.
const { api, pool, resetDb, userToken } = require('./helpers');
const { parseVcDate, parseWeight, weightLbs, parseCuft, fcOf, groupRows, fieldsOf } = require('../utils/amazonVcImport');

const auth = (t) => ({ Authorization: `Bearer ${t}` });
let admin; let clerk; let operator; let guest;

const HEADER = 'PO ID,SKUs,ASIN,Title,ASIN Units,Expected contents,ARN,ASN,Status,Scheduled pick up,Requested pick up,Pick up date,Estimated delivery date,Delivery date,Total cartons,Total weight,Total volume,Stacked pallets,Unstacked pallets,Carrier SCAC,Carrier name,Mode,Ship from,Ship to,Pickup loading type,Trailer ID';
// The real Vendor Central row from the client, unchanged.
const REAL_ROW = `1MW49PJP,B08D9162YK,B08D9162YK,"MADE IN CANADA - Nature's Mix Simply Almond Granola - Low Sugar - Local Ingredients, Simply Almond Granola, 550 Grams",24,"1 SKUs, 24, Units",48687702931,,Pending pick up,"Fri, Dec 18, 2026 EST","Fri, Dec 18, 2026 EST",,,,2,32 lbs,1 CuFt,0,0,UPSN,UNITED PARCEL SERVICE INC,SP,"Nature's Mix,53 Cowansview Unit J, CAMBRIDGE,ON N1R7L2","YYZ7,YYZ7,12724 Coleraine Drive, Bolton,L7E 4L8",LIVE_LOADED,`;
const REAL = `${HEADER}\r\n${REAL_ROW}\r\n`;

const post = (token, csv, query = '') => api().post(`/api/amazon/import/shipment-details${query}`).set(auth(token)).send({ csv });
async function po(number, fc, state = 'Acknowledged') {
  const { rows: [p] } = await pool.query(
    'INSERT INTO amazon_purchase_orders (po_number, po_state, ship_to_party_id, raw) VALUES ($1,$2,$3,\'{}\') RETURNING id', [number, state, fc]
  );
  return p.id;
}
const shipmentOf = async (arn) => (await pool.query('SELECT * FROM amazon_shipments WHERE arn = $1', [arn])).rows;

beforeAll(async () => {
  await resetDb();
  await pool.query("DELETE FROM app_settings WHERE key = 'amazon_connection_mode'");
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  operator = await userToken('Production Operator');
  guest = await userToken('View-Only Guest');
});
beforeEach(async () => {
  await pool.query('TRUNCATE amazon_shipment_pos, amazon_shipments, amazon_purchase_orders, audit_log CASCADE');
});
afterAll(() => pool.end());

describe('parsers', () => {
  test('dates', () => {
    expect(parseVcDate('Fri, Dec 18, 2026 EST')).toBe('2026-12-18');
    expect(parseVcDate('Mon, Jan 4, 2027 PST')).toBe('2027-01-04');
    expect(parseVcDate('2026-12-18')).toBe('2026-12-18');
    expect(parseVcDate('')).toBeNull();
    expect(parseVcDate('Fri, Feb 31, 2026 EST')).toBeNull();
    expect(parseVcDate('soon')).toBeNull();
  });
  test('weight, volume and FC code', () => {
    expect(parseWeight('32 lbs')).toEqual({ value: 32, unit: 'lbs' });
    expect(parseWeight('1,250.5 lb')).toEqual({ value: 1250.5, unit: 'lbs' });
    expect(weightLbs(parseWeight('10 kg'))).toBe(22.05);
    expect(parseWeight('heavy')).toBeNull();
    expect(parseCuft('1 CuFt')).toBe(1);
    expect(parseCuft('12.5 CuFt')).toBe(12.5);
    expect(fcOf('YYZ7,YYZ7,12724 Coleraine Drive, Bolton,L7E 4L8')).toBe('YYZ7');
  });
  test('the real example row is read exactly, with commas inside quoted fields', () => {
    const { groups } = groupRows(REAL);
    expect(groups).toHaveLength(1);
    const g = groups[0];
    expect(g.arn).toBe('48687702931');
    expect(g.po_numbers).toEqual(['1MW49PJP']);
    expect(g.rows[0].Title).toBe("MADE IN CANADA - Nature's Mix Simply Almond Granola - Low Sugar - Local Ingredients, Simply Almond Granola, 550 Grams");
    expect(g.rows[0]['Expected contents']).toBe('1 SKUs, 24, Units');
    expect(g.rows[0]['Ship from']).toBe("Nature's Mix,53 Cowansview Unit J, CAMBRIDGE,ON N1R7L2");
    expect(g.rows[0]['Ship to']).toBe('YYZ7,YYZ7,12724 Coleraine Drive, Bolton,L7E 4L8');
    expect(fieldsOf(g)).toEqual({
      vc_status: 'Pending pick up', carrier: 'UNITED PARCEL SERVICE INC', carrier_scac: 'UPSN', mode: 'SP',
      requested_pickup_date: '2026-12-18', scheduled_pickup_date: '2026-12-18',
      total_cartons_vc: 2, estimated_weight_lbs: 32, total_volume_cuft: 1
    });
  });
  test('columns are matched by name, not position; extra columns are ignored', () => {
    const csv = 'Zzz,Ship to,ARN,Whatever,PO ID\nx,"YYZ4,a",A1,y,P1\n';
    const { groups } = groupRows(csv);
    expect(groups[0]).toMatchObject({ arn: 'A1', po_numbers: ['P1'] });
  });
  test('missing required columns are named', () => {
    expect(() => groupRows('PO ID,Status\n1,x')).toThrow(/missing columns ARN, Ship to/);
  });
});

describe('connection mode', () => {
  test('defaults to file while the API keys are not set, and is saved by an admin only', async () => {
    const before = await api().get('/api/amazon/settings').set(auth(admin));
    expect(before.status).toBe(200);
    expect(before.body.amazon_connection_mode).toBe('file');
    expect((await api().get('/api/amazon/status').set(auth(admin))).body.connection_mode).toBe('file');

    expect((await api().put('/api/amazon/settings').set(auth(clerk)).send({ amazon_connection_mode: 'api' })).status).toBe(403);
    expect((await api().put('/api/amazon/settings').set(auth(admin)).send({ amazon_connection_mode: 'soap' })).status).toBe(400);
    const saved = await api().put('/api/amazon/settings').set(auth(admin)).send({ amazon_connection_mode: 'api' });
    expect(saved.body.amazon_connection_mode).toBe('api');
    expect((await api().get('/api/amazon/status').set(auth(admin))).body.connection_mode).toBe('api');
    await api().put('/api/amazon/settings').set(auth(admin)).send({ amazon_connection_mode: 'file' });
  });
});

describe('POST /api/amazon/import/shipment-details', () => {
  test('permissions and input checks', async () => {
    expect((await post(guest, REAL)).status).toBe(403);
    expect((await post(operator, REAL)).status).toBe(403);
    expect((await api().post('/api/amazon/import/shipment-details').send({ csv: REAL })).status).toBe(401);
    expect((await post(clerk, '')).status).toBe(400);
    expect((await api().post('/api/amazon/import/shipment-details').set(auth(clerk)).send({})).status).toBe(400);
    const bad = await post(clerk, 'PO ID,Status\n1,x');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/ARN/);
    expect((await post(clerk, `${HEADER}\n"1MW,`)).status).toBe(400);
    const big = await post(clerk, `${HEADER}\n${'x'.repeat(2 * 1024 * 1024 + 1)}`);
    expect(big.status).toBe(400);
  });

  test('the real row creates a draft with the Amazon fields and the raw row', async () => {
    await po('1MW49PJP', 'YYZ7');
    const res = await post(clerk, REAL);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dry_run: false, attached: [], updated: [], skipped: [], unknown_pos: [] });
    expect(res.body.created).toHaveLength(1);
    expect(res.body.created[0]).toMatchObject({ arn: '48687702931', po_numbers: ['1MW49PJP'] });
    expect(res.body.created[0].info).toEqual({
      fc: 'YYZ7', vc_status: 'Pending pick up', requested_pickup_date: '2026-12-18', scheduled_pickup_date: '2026-12-18',
      carrier: 'UNITED PARCEL SERVICE INC', total_cartons: 2, weight_lbs: 32, volume_cuft: 1
    });
    const list = (await api().get('/api/amazon/shipments').set(auth(clerk))).body;
    expect(list[0]).toMatchObject({ arn: '48687702931', vc_status: 'Pending pick up', scheduled_pickup_date: '2026-12-18', total_cartons_vc: 2 });
    expect(list[0].vc_imported_at).not.toBeNull();
    const [s] = await shipmentOf('48687702931');
    expect(s).toMatchObject({
      status: 'draft', ship_to_party_id: 'YYZ7', vc_status: 'Pending pick up', carrier: 'UNITED PARCEL SERVICE INC',
      carrier_scac: 'UPSN', mode: 'SP', requested_pickup_date: '2026-12-18', scheduled_pickup_date: '2026-12-18',
      total_cartons_vc: 2, vc_asn: null
    });
    expect(Number(s.estimated_weight_lbs)).toBe(32);
    expect(Number(s.total_volume_cuft)).toBe(1);
    expect(s.vc_imported_at).not.toBeNull();
    expect(s.vc_import[0].Title).toMatch(/Local Ingredients, Simply Almond Granola, 550 Grams$/);
    const { rows: audit } = await pool.query("SELECT action FROM audit_log WHERE entity = 'amazon_shipment' AND entity_id = $1", [s.id]);
    expect(audit.map((a) => a.action)).toEqual(['CREATE']);
    // Nothing else moved: no cartons, status still draft.
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_cartons')).rows[0].n).toBe(0);
  });

  test('dryRun reports without saving', async () => {
    await po('1MW49PJP', 'YYZ7');
    const res = await post(clerk, REAL, '?dryRun=true');
    expect(res.status).toBe(200);
    expect(res.body.dry_run).toBe(true);
    expect(res.body.created).toEqual([expect.objectContaining({ arn: '48687702931', shipment_id: null, po_numbers: ['1MW49PJP'] })]);
    expect((await shipmentOf('48687702931'))).toHaveLength(0);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_shipments')).rows[0].n).toBe(0);
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'amazon_shipment'")).rows[0].n).toBe(0);
  });

  test('two rows with the same ARN make one shipment with both POs', async () => {
    await po('PO-A', 'YYZ7'); await po('PO-B', 'YYZ7');
    const row = (poId, asin) => `${poId},SKU,${asin},"Title, with comma",12,"1 SKUs, 12, Units",999000111,,Pending pick up,,"Mon, Jan 4, 2027 EST",,,,3,40 lbs,2 CuFt,0,0,UPSN,UPS,SP,"Ship, from","YYZ7,YYZ7,Addr",LIVE_LOADED,`;
    const res = await post(clerk, `${HEADER}\n${row('PO-A', 'ASIN1')}\n${row('PO-B', 'ASIN2')}\n`);
    expect(res.body.created).toHaveLength(1);
    expect(res.body.created[0].po_numbers).toEqual(['PO-A', 'PO-B']);
    const [s] = await shipmentOf('999000111');
    expect(s.total_cartons_vc).toBe(3); // repeated shipment-level value, not summed
    expect(s.vc_import).toHaveLength(2);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_shipment_pos WHERE amazon_shipment_id = $1', [s.id])).rows[0].n).toBe(2);
  });

  test('re-import updates the same shipment instead of duplicating, and keeps status', async () => {
    await po('1MW49PJP', 'YYZ7');
    await post(clerk, REAL);
    const [first] = await shipmentOf('48687702931');
    await pool.query("UPDATE amazon_shipments SET status = 'ready' WHERE id = $1", [first.id]);
    const changed = REAL.replace('Pending pick up', 'Picked up').replace(',2,32 lbs,1 CuFt', ',4,50 lbs,3 CuFt').replace(',UPSN,UNITED', ',FDEG,UNITED');
    const res = await post(clerk, changed);
    expect(res.status).toBe(200);
    expect(res.body.created).toHaveLength(0);
    expect(res.body.updated).toHaveLength(1);
    expect(res.body.updated[0]).toMatchObject({ arn: '48687702931', shipment_id: first.id, status: 'ready' });
    expect(res.body.updated[0].changed.sort()).toEqual(['carrier_scac', 'estimated_weight_lbs', 'total_cartons_vc', 'total_volume_cuft', 'vc_status']);
    const rows = await shipmentOf('48687702931');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'ready', vc_status: 'Picked up', carrier_scac: 'FDEG', total_cartons_vc: 4 });
    expect(Number(rows[0].estimated_weight_lbs)).toBe(50);
    const { rows: audit } = await pool.query("SELECT action FROM audit_log WHERE entity = 'amazon_shipment' AND entity_id = $1 ORDER BY created_at", [first.id]);
    expect(audit.map((a) => a.action)).toEqual(['CREATE', 'UPDATE']);
  });

  test('attaches the ARN to an existing draft with exactly these POs at the same FC', async () => {
    await po('1MW49PJP', 'YYZ7'); await po('OTHER', 'YYZ7');
    const draft = (await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['1MW49PJP'] })).body;
    const wrong = (await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['1MW49PJP', 'OTHER'] })).body;
    const res = await post(clerk, REAL);
    expect(res.body.created).toHaveLength(0);
    expect(res.body.attached).toEqual([expect.objectContaining({ arn: '48687702931', shipment_id: draft.id, po_numbers: ['1MW49PJP'] })]);
    expect((await shipmentOf('48687702931')).map((s) => s.id)).toEqual([draft.id]);
    expect((await pool.query('SELECT arn FROM amazon_shipments WHERE id = $1', [wrong.id])).rows[0].arn).toBeNull();
  });

  test('a draft for another FC is not attached', async () => {
    await po('1MW49PJP', 'YYZ4');
    await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['1MW49PJP'] });
    const res = await post(clerk, REAL);
    expect(res.body.attached).toHaveLength(0);
    expect(res.body.created).toHaveLength(1);
  });

  test('unknown POs are reported, never created', async () => {
    await po('PO-A', 'YYZ7');
    const row = (poId, arn) => `${poId},SKU,ASIN,T,12,x,${arn},,Pending pick up,,,,,,1,10 lbs,1 CuFt,0,0,UPSN,UPS,SP,From,"YYZ7,YYZ7,Addr",LIVE_LOADED,`;
    const res = await post(clerk, `${HEADER}\n${row('PO-A', 'ARN1')}\n${row('PO-A', 'ARN2')}\n${row('GHOST', 'ARN2')}\n${row('NOPE', 'ARN3')}\n`);
    expect(res.status).toBe(200);
    expect(res.body.unknown_pos).toEqual(['GHOST', 'NOPE']);
    // ARN2 has one known and one unknown PO: a draft for the known one, the unknown one reported.
    expect(res.body.created.map((c) => [c.arn, c.po_numbers])).toEqual([['ARN1', ['PO-A']], ['ARN2', ['PO-A']]]);
    expect(res.body.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ arn: 'ARN3', reason: expect.stringMatching(/NOPE/) })
    ]));
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM amazon_purchase_orders WHERE po_number IN ('GHOST','NOPE')")).rows[0].n).toBe(0);
  });

  test('a row without an ARN is skipped, and a closed PO is skipped with its reason', async () => {
    await po('PO-A', 'YYZ7'); await po('PO-C', 'YYZ7', 'Closed');
    const row = (poId, arn) => `${poId},SKU,ASIN,T,12,x,${arn},,Pending pick up,,,,,,1,10 lbs,1 CuFt,0,0,UPSN,UPS,SP,From,"YYZ7,YYZ7,Addr",LIVE_LOADED,`;
    const res = await post(clerk, `${HEADER}\n${row('PO-A', '')}\n${row('PO-C', 'ARN9')}\n`);
    expect(res.body.created).toHaveLength(0);
    expect(res.body.skipped).toHaveLength(2);
    expect(res.body.skipped[0]).toMatchObject({ arn: null, reason: expect.stringMatching(/no ARN/) });
    expect(res.body.skipped[1]).toMatchObject({ arn: 'ARN9', reason: expect.stringMatching(/Closed/) });
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_shipments')).rows[0].n).toBe(0);
  });

  test('unknown extra values do not break a mode or SCAC the ERP cannot hold', async () => {
    await po('PO-A', 'YYZ7');
    const row = 'PO-A,SKU,ASIN,T,12,x,ARN5,,Pending pick up,,,,,,1,10 lbs,1 CuFt,0,0,TOOLONGSCAC,UPS,FTL,From,"YYZ7,YYZ7,Addr",LIVE_LOADED,';
    const res = await post(clerk, `${HEADER}\n${row}\n`);
    expect(res.body.created).toHaveLength(1);
    const [s] = await shipmentOf('ARN5');
    expect(s.mode).toBe('SP');          // column default kept
    expect(s.carrier_scac).toBe('UPSN'); // column default kept
  });
});

describe('DD-Mon-YYYY dates in the shipment details parser', () => {
  test('07-Dec-2026', () => {
    expect(parseVcDate('07-Dec-2026')).toBe('2026-12-07');
  });
});
