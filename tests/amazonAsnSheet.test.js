// Amazon file mode part 3: fill Amazon's ASN spreadsheet from a packed shipment. No SP-API, no network.
// Fixture: a real template (2 boxes, 1 line: PO 1MW49PJP / AMZA02, confirmed 24) with fake addresses.
const fs = require('fs');
const path = require('path');
const { api, pool, resetDb, userToken } = require('./helpers');
const sheet = require('../utils/amazonAsnSheet');

const auth = (t) => ({ Authorization: `Bearer ${t}` });
const TEMPLATE = fs.readFileSync(path.join(__dirname, 'fixtures', 'asn_template_sample.xlsx'));
const CODES = ['AMZNCC00007598145225', 'AMZNCC00007598145229'];
const TRACK = ['1Z999AA10123456793', '1Z999AA10123456784'];
let admin; let clerk; let operator; let shipId; let itemId; let batchId;

const body = (buf = TEMPLATE) => ({ xlsx_base64: buf.toString('base64') });
const url = (q = '') => `/api/amazon/shipments/${shipId}/asn-spreadsheet${q}`;
const binary = (res, cb) => { const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => cb(null, Buffer.concat(chunks))); };
const run = (token, buf, q = '') => api().post(url(q)).set(auth(token)).send(body(buf));
const download = (token, buf) => api().post(url('?dryRun=false')).set(auth(token)).buffer(true).parse(binary).send(body(buf));
const codesInDb = async () => (await pool.query('SELECT carton_number, amazon_carton_id FROM amazon_cartons WHERE amazon_shipment_id = $1 ORDER BY carton_number', [shipId])).rows.map((r) => r.amazon_carton_id);
const shipment = async () => (await api().get(`/api/amazon/shipments/${shipId}`).set(auth(clerk))).body;
// The template with some shared strings renamed (to break it in a specific way).
const withStrings = (pairs) => {
  const zip = sheet.readZip(TEMPLATE);
  let sst = sheet.entryData(zip, 'xl/sharedStrings.xml').toString('utf8');
  for (const [a, b] of pairs) sst = sst.split(`<t>${a}</t>`).join(`<t>${b}</t>`);
  return sheet.writeZip(zip, { 'xl/sharedStrings.xml': Buffer.from(sst) });
};

const plan = () => [1, 2].map((n) => ({
  carton_number: n, tracking_number: TRACK[n - 1], weight_kg: 5.2, length_cm: 40, width_cm: 30, height_cm: 25,
  items: [{ po_item_id: itemId, batch_id: batchId, quantity: 12 }]
}));

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  operator = await userToken('Production Operator');
  const recipe = (await pool.query("INSERT INTO recipes (name) VALUES ('Simply Almond') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO amazon_item_map (vendor_sku, recipe_id, format, unit_type) VALUES ('AMZA02', $1, '575g', 'bag')", [recipe]);
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  batchId = (await pool.query(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, best_before_date, bins_count, status, packaged_at)
     VALUES ('B-ASN-1',$1,$2,($2::date + 300),2,'Released',NOW()) RETURNING id`, [recipe, day]
  )).rows[0].id;
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, bags_575g) VALUES ($1, 4, 0)', [batchId]);
  const p = (await pool.query(
    `INSERT INTO amazon_purchase_orders (po_number, po_state, ship_to_party_id, selling_party_id, raw) VALUES ('1MW49PJP','Acknowledged','YYZ7','9ZMS5','{}') RETURNING id`
  )).rows[0].id;
  itemId = (await pool.query(
    `INSERT INTO amazon_po_items (po_id, item_seq, asin, vendor_sku, ordered_qty, accepted_qty, ordered_unit, ordered_unit_size, recipe_id, format, unit_type, raw)
     VALUES ($1,'AMZA02','B08D9162YK','AMZA02',24,24,'Eaches',1,$2,'575g','bag','{}') RETURNING id`, [p, recipe]
  )).rows[0].id;
  shipId = (await api().post('/api/amazon/shipments').set(auth(clerk)).send({ po_numbers: ['1MW49PJP'] })).body.id;
  await api().put(`/api/amazon/shipments/${shipId}`).set(auth(clerk)).send({ mode: 'SP', requested_pickup_date: '2026-12-18' });
  const saved = await api().put(`/api/amazon/shipments/${shipId}/cartons`).set(auth(clerk)).send({ cartons: plan() });
  expect(saved.status).toBe(200);
});
afterAll(async () => { await pool.end(); });

describe('readTemplate', () => {
  test('finds the ASN number, the two AMZNCC boxes and the PO line', () => {
    const t = sheet.readTemplate(TEMPLATE);
    expect(t.asn_number).toBe('51794028772');
    expect(t.boxes).toEqual([
      { index: 1, amzncc: CODES[0], qty_col: 'J', exp_col: 'K', lot_col: 'L' },
      { index: 2, amzncc: CODES[1], qty_col: 'M', exp_col: 'N', lot_col: 'O' }
    ]);
    expect(t.rows).toEqual([{ row: 5, po: '1MW49PJP', sku: 'AMZA02', upc: '853814001523', asin: 'B08D9162YK', confirmed: 24, previous: 0 }]);
    expect(t.refs).toMatchObject({ date: 'B3', carrier: 'D3', ref: 'F3', tracking: 'H3', cartons: 'B6', pallets: 'B7', weight: 'B8', volume: 'B9' });
    expect(t.info).toMatchObject({ carrier: 'UPSN', ref: '10624', tracking: ['1Z999AA10123456793', '1Z999AA10123456784'], cartons: 2 });
  });

  test('says clearly when the file is not this template', () => {
    expect(() => sheet.readTemplate(Buffer.from('hello'))).toThrow(/not an Excel/);
    expect(() => sheet.readTemplate(withStrings([['PO Number', 'Order']]))).toThrow(/"PO Number" column is missing/);
    expect(() => sheet.readTemplate(withStrings([['Model Number', 'Thing']]))).toThrow(/"Model Number" column is missing/);
    expect(() => sheet.readTemplate(withStrings([['Box 1 - Qty', 'x'], ['Box 2 - Qty', 'x'], [CODES[0], 'x'], [CODES[1], 'x']]))).toThrow(/no box columns/);
    const zip = sheet.readZip(TEMPLATE);
    const wb = sheet.entryData(zip, 'xl/workbook.xml').toString('utf8').replace('name="ASN Request"', 'name="Other"');
    expect(() => sheet.readTemplate(sheet.writeZip(zip, { 'xl/workbook.xml': Buffer.from(wb) }))).toThrow(/no "ASN Request" sheet/);
  });
});

describe('check (unit)', () => {
  let s; let t;
  beforeEach(async () => { s = await shipment(); t = sheet.readTemplate(TEMPLATE); });

  test('happy path has no errors; weight and volume are whole numbers, rounded up', () => {
    const r = sheet.check(s, t);
    expect(r.errors).toEqual([]);
    expect(r.cartons.map((c) => [c.box, c.amzncc, c.items[0].sku, c.items[0].qty, c.items[0].lot])).toEqual([
      [1, CODES[0], 'AMZA02', 12, 'B-ASN-1'], [2, CODES[1], 'AMZA02', 12, 'B-ASN-1']
    ]);
    expect(r.sheet).toMatchObject({ date: '2026-12-18', weight: 23, volume: 3, tracking: TRACK.join(',') }); // 10.4 kg = 22.9 lb; 2 x 1.06 cuFt = 2.1
    expect(r.warnings.join()).toMatch(/carton ID type is SSCC/); // the shipment's setting is not AMZNCC
  });

  test('carton count differs: tells the user to set the same count in Vendor Central step 2', () => {
    s.cartons.pop();
    expect(sheet.check(s, t).errors[0]).toMatch(/2 box\(es\) but the shipment has 1 carton\(s\).*step 2/);
  });

  test('a different set of POs is refused', () => {
    s.pos = [{ po_number: 'OTHER123' }];
    expect(sheet.check(s, t).errors.join()).toMatch(/PO 1MW49PJP.*PO OTHER123/);
  });

  test('a carton item that is not a row of the template', () => {
    s.cartons[0].items[0].vendor_sku = 'AMZZ99';
    expect(sheet.check(s, t).errors.join()).toMatch(/AMZZ99: This line item does not exist on the PO/);
  });

  test('over quantity uses Amazon wording (confirmed minus previous ASNs)', () => {
    t.rows[0].previous = 6;
    expect(sheet.check(s, t).errors.join()).toMatch(/Can not ship more than the difference of Confirmed Quantities and Previous ASNs \(24 to ship, 18 allowed/);
  });

  test('missing lot, missing expiry, past or today expiry', () => {
    s.cartons[0].items[0].lot_number = '';
    s.cartons[1].items[0].expiry_date = null;
    const e = sheet.check(s, t).errors.join('\n');
    expect(e).toMatch(/Carton 1.*Please provide Lot number\./);
    expect(e).toMatch(/Carton 2.*Please provide Expiry date\./);
    s.cartons[0].items[0].lot_number = 'L1'; s.cartons[1].items[0].expiry_date = '2020-01-01';
    expect(sheet.check(s, t).errors.join()).toMatch(/Carton 2.*Expiry date should be in future/);
    const now = new Date('2026-12-16T10:00:00Z');
    s.cartons[1].items[0].expiry_date = '2026-12-16';
    expect(sheet.check(s, t, { now }).errors.join()).toMatch(/Expiry date should be in future/);
    s.cartons[1].items[0].expiry_date = '2026-12-17';
    expect(sheet.check(s, t, { now }).errors).toEqual([]);
  });

  test('one carton holding the same SKU from two lots is an error', () => {
    s.cartons[0].items.push({ ...s.cartons[0].items[0], lot_number: 'B-OTHER', quantity: 1 });
    expect(sheet.check(s, t).errors.join()).toMatch(/Carton 1.*holds lots B-ASN-1 and B-OTHER.*one lot and one expiry date per box/);
  });

  test('Small Parcel needs one tracking ID per carton, with the exact message', () => {
    s.cartons[1].tracking_number = null;
    expect(sheet.check(s, t).errors.join()).toContain('The number of Small Parcel tracking IDs does not match the carton count');
    s.mode = 'LTL';
    expect(sheet.check(s, t).errors).toEqual([]);
  });

  test('weight and volume fall back to the shipment values, else block', () => {
    s.cartons.forEach((c) => { c.weight_kg = null; c.length_cm = null; });
    expect(sheet.check(s, t).errors.join('\n')).toMatch(/weight is not known[\s\S]*volume is not known/);
    s.estimated_weight_lbs = '31.2'; s.total_volume_cuft = '0.4';
    const r = sheet.check(s, t);
    expect(r.errors).toEqual([]);
    expect(r.sheet).toMatchObject({ weight: 32, volume: 1 });
  });

  test('warns (does not block) on a different ASN number or shipper reference', () => {
    s.vc_asn = '999'; s.invoice_number = 'INV-7'; s.carton_id_type = 'AMZNCC';
    const r = sheet.check(s, t);
    expect(r.errors).toEqual([]);
    expect(r.warnings.join('\n')).toMatch(/ASN number in the file \(51794028772\) differs.*\(999\)[\s\S]*shipper's reference in the file \(10624\) differs/);
  });
});

describe('prep', () => {
  test('carton count, tracking IDs one per line, and what is missing', async () => {
    const r = (await api().get(`/api/amazon/shipments/${shipId}/asn-sheet-prep`).set(auth(clerk))).body;
    expect(r).toMatchObject({ carton_count: 2, mode: 'SP', tracking_ids: TRACK, tracking_text: TRACK.join('\n'), missing: [] });
    const s = await shipment(); s.cartons[1].tracking_number = null; s.cartons[0].items[0].expiry_date = null;
    expect(sheet.prep(s).missing).toEqual(['Carton 1, AMZA02: no expiry date', 'Carton 2 has no tracking number']);
  });
});

describe('API', () => {
  test('dry run reports and writes nothing', async () => {
    const res = await run(clerk, TEMPLATE, '?dryRun=true');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ dry_run: true, ok: true, asn_number: '51794028772', boxes: 2, errors: [] });
    expect(res.body.cartons.map((c) => [c.box, c.amzncc, c.items[0].sku, c.items[0].qty, c.items[0].lot])).toEqual([
      [1, CODES[0], 'AMZA02', 12, 'B-ASN-1'], [2, CODES[1], 'AMZA02', 12, 'B-ASN-1']
    ]);
    expect(await codesInDb()).toEqual([null, null]);
    expect((await pool.query("SELECT vc_asn FROM amazon_shipments WHERE id = $1", [shipId])).rows[0].vc_asn).toBeNull();
    expect((await pool.query("SELECT 1 FROM audit_log WHERE action = 'AMAZON_ASN_SHEET'")).rowCount).toBe(0);
  });

  test('a dry run with problems says ok: false; a real run is refused with the list and saves nothing', async () => {
    await pool.query('UPDATE amazon_carton_items SET expiry_date = $1', ['2020-01-01']);
    const dry = await run(clerk, TEMPLATE, '?dryRun=true');
    expect(dry.body.ok).toBe(false);
    expect(dry.body.errors.join()).toMatch(/Expiry date should be in future/);
    const real = await run(clerk, TEMPLATE, '?dryRun=false');
    expect(real.status).toBe(400);
    expect(real.body.details.join()).toMatch(/Expiry date should be in future/);
    expect(await codesInDb()).toEqual([null, null]);
    await pool.query("UPDATE amazon_carton_items SET expiry_date = CURRENT_DATE + 200");
  });

  test('a real run returns the filled file and stores both AMZNCC codes and the ASN number', async () => {
    const res = await download(clerk, TEMPLATE);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe('attachment; filename="ASN 51794028772 filled.xlsx"');
    expect(res.headers['content-type']).toMatch(/spreadsheetml\.sheet/);
    expect(await codesInDb()).toEqual(CODES);
    expect((await pool.query('SELECT vc_asn FROM amazon_shipments WHERE id = $1', [shipId])).rows[0].vc_asn).toBe('51794028772');
    const audit = (await pool.query("SELECT after_state FROM audit_log WHERE action = 'AMAZON_ASN_SHEET'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].after_state).toMatchObject({ source: 'asn_sheet', asn_number: '51794028772', amazon_carton_ids: { 1: CODES[0], 2: CODES[1] } });
    // the global setting is untouched
    expect((await pool.query("SELECT 1 FROM app_settings WHERE key = 'amazon_carton_id_type'")).rowCount).toBe(0);

    // The filled file: same entries, only the two sheets and the shared strings differ, and it re-reads.
    const out = res.body;
    const a = sheet.readZip(TEMPLATE); const b = sheet.readZip(out);
    expect(b.entries.map((e) => e.name)).toEqual(a.entries.map((e) => e.name));
    const changed = ['xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', 'xl/sharedStrings.xml'];
    for (const e of a.entries) {
      const o = b.entries.find((x) => x.name === e.name);
      if (changed.includes(e.name)) { expect(sheet.entryData(b, e.name).equals(sheet.entryData(a, e.name))).toBe(false); continue; }
      expect(b.buf.subarray(o.offset, o.end).equals(a.buf.subarray(e.offset, e.end))).toBe(true); // byte for byte
    }
    const sheet1 = sheet.entryData(b, 'xl/worksheets/sheet1.xml').toString('utf8');
    const cell = (ref) => new RegExp(`<c r="${ref}"[^>]*?>(?:<f>.*?</f>)?<v>(.*?)</v></c>`).exec(sheet1)?.[1];
    const sst = require('../utils/amazonAsnSheet');
    const again = sst.readTemplate(out); // still opens, still the same template
    expect(again.boxes.map((x) => x.amzncc)).toEqual(CODES);
    expect(cell('J5')).toBe('12'); expect(cell('M5')).toBe('12');
    expect(Number(cell('K5'))).toBeGreaterThan(46000); expect(cell('N5')).toBe(cell('K5')); // Excel serial dates
    const strings = [...sheet.entryData(b, 'xl/sharedStrings.xml').toString('utf8').matchAll(/<si>(.*?)<\/si>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''));
    expect(strings[Number(cell('L5'))]).toBe('B-ASN-1'); expect(strings[Number(cell('O5'))]).toBe('B-ASN-1');
    const info = sheet.entryData(b, 'xl/worksheets/sheet2.xml').toString('utf8');
    const icell = (ref) => new RegExp(`<c r="${ref}"[^>]*?><v>(.*?)</v></c>`).exec(info)?.[1];
    expect(strings[Number(icell('H3'))]).toBe(TRACK.join(','));
    expect(icell('B6')).toBe('2'); expect(icell('B7')).toBe('0'); expect(icell('B8')).toBe('23'); expect(icell('B9')).toBe('3');
    expect(icell('B3')).toBe(String(sheet.serialOf('2026-12-18')));
    expect(sheet.entryData(b, 'xl/sharedStrings.xml').toString('utf8')).toMatch(/<sst [^>]*count="\d+" uniqueCount="\d+"/);
    expect(/uniqueCount="(\d+)"/.exec(sheet.entryData(b, 'xl/sharedStrings.xml').toString('utf8'))[1]).toBe(String(strings.length));
  });

  test('running it again is idempotent: same file, same codes, no change to record', async () => {
    const first = (await download(clerk, TEMPLATE)).body;
    const second = (await download(clerk, TEMPLATE)).body;
    expect(second.equals(first)).toBe(true);
    expect(await codesInDb()).toEqual(CODES);
    const last = (await pool.query("SELECT after_state FROM audit_log WHERE action = 'AMAZON_ASN_SHEET' ORDER BY created_at DESC LIMIT 1")).rows[0];
    expect(last.after_state.amazon_carton_ids).toEqual({});
  });

  test('a filled file can be read and filled again', async () => {
    const filled = (await download(clerk, TEMPLATE)).body;
    const res = await run(clerk, filled, '?dryRun=true');
    expect(res.body.ok).toBe(true);
  });

  test('a Production Operator is denied; other bad input is a clear 400', async () => {
    expect((await run(operator, TEMPLATE, '?dryRun=true')).status).toBe(403);
    expect((await run(clerk, Buffer.from('not a spreadsheet'), '?dryRun=true')).status).toBe(400);
    expect((await api().post(url('?dryRun=true')).set(auth(clerk)).send({})).status).toBe(400);
    expect((await api().post(url('?dryRun=true')).send(body())).status).toBe(401);
    expect((await run(admin, TEMPLATE, '?dryRun=true')).status).toBe(200);
  });
});
