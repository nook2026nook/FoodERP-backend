// Amazon file mode, part 2: the Vendor Central "Export PO items to CSV" import.
const fs = require('fs');
const path = require('path');
const { api, pool, resetDb, userToken } = require('./helpers');
const { parseVcDate } = require('../utils/amazonVcImport');

const FIXTURE = fs.readFileSync(path.join(__dirname, 'fixtures', 'vc_po_items_sample.csv'), 'utf8');
const auth = (t) => ({ Authorization: `Bearer ${t}` });
let admin; let clerk; let operator; let guest; let honey;

const post = (token, csv, dryRun) => api().post(`/api/amazon/import/po-items${dryRun === undefined ? '' : `?dryRun=${dryRun}`}`).set(auth(token)).send({ csv });
const dayOf = (col, po) => pool.query(`SELECT to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM amazon_purchase_orders WHERE po_number = $1`, [po]).then((r) => r.rows[0].d);
const poRow = (n) => pool.query('SELECT * FROM amazon_purchase_orders WHERE po_number = $1', [n]).then((r) => r.rows[0]);
const items = (n) => pool.query(
  `SELECT i.* FROM amazon_po_items i JOIN amazon_purchase_orders p ON p.id = i.po_id WHERE p.po_number = $1 ORDER BY i.item_seq`, [n]
).then((r) => r.rows);
const counts = async () => ({
  pos: (await pool.query('SELECT COUNT(*)::int AS n FROM amazon_purchase_orders')).rows[0].n,
  items: (await pool.query('SELECT COUNT(*)::int AS n FROM amazon_po_items')).rows[0].n
});

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  operator = await userToken('Production Operator');
  guest = await userToken('View-Only Guest');
  honey = (await pool.query("INSERT INTO recipes (name) VALUES ('Maple Walnut') RETURNING id")).rows[0].id;
});
beforeEach(async () => {
  await pool.query('TRUNCATE amazon_carton_items, amazon_cartons, amazon_shipment_pos, amazon_shipments, amazon_po_items, amazon_purchase_orders, amazon_item_map, amazon_sync_log, audit_log CASCADE');
  await pool.query("INSERT INTO amazon_item_map (vendor_sku, recipe_id, format, unit_type) VALUES ('AMZA07', $1, '575g', 'bag')", [honey]);
});
afterAll(async () => { await pool.end(); });

describe('DD-Mon-YYYY dates', () => {
  test('parsed, and the older formats still work', () => {
    expect(parseVcDate('07-Dec-2026')).toBe('2026-12-07');
    expect(parseVcDate('7-dec-2026')).toBe('2026-12-07');
    expect(parseVcDate('31-Feb-2026')).toBeNull();
    expect(parseVcDate('07-Xyz-2026')).toBeNull();
    expect(parseVcDate('Fri, Dec 18, 2026 EST')).toBe('2026-12-18');
    expect(parseVcDate('2026-12-18')).toBe('2026-12-18');
  });
});

describe('POST /api/amazon/import/po-items', () => {
  test('permissions and input checks', async () => {
    expect((await post(guest, FIXTURE)).status).toBe(403);
    expect((await post(operator, FIXTURE)).status).toBe(403);
    expect((await api().post('/api/amazon/import/po-items').send({ csv: FIXTURE })).status).toBe(401);
    expect((await post(clerk, '')).status).toBe(400);
    const bad = await post(clerk, 'PO,ASIN,Status\n1,B0,Confirmed');
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/missing columns Model number, Requested quantity/);
    expect((await post(clerk, 'PO,Model number,ASIN,Requested quantity\n"1,2,3,4')).status).toBe(400);
    expect((await counts()).pos).toBe(0);
  });

  test('dry run of the fixture reports everything and writes nothing', async () => {
    const res = await post(clerk, FIXTURE, true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      dry_run: true, created: ['2QPOTJ2J', '3ABCDEF1', '4XYZ7777', '5GFFREE1'], updated: [], skipped: [],
      totals: { pos: 4, lines: 5, cancelled_lines: 1 }
    });
    expect(res.body.unmapped_skus.map((u) => u.vendor_sku)).toEqual(['AMZA02', 'AMZB02', 'AMZGFD01']);
    expect(res.body.unmapped_skus[0]).toMatchObject({ asin: 'B08D9162YK', product_name: expect.stringMatching(/Simply Almond/) });
    const d = res.body.details.find((x) => x.po === '2QPOTJ2J');
    expect(d).toMatchObject({ action: 'create', fc: 'YVR2', window_start: '2026-12-07', window_end: '2026-12-10', cancel_deadline: '2026-12-25', vc_status: 'Confirmed' });
    expect(d.lines.map((l) => [l.vendor_sku, l.mapped, l.requested, l.accepted, l.remaining])).toEqual([['AMZA07', true, 12, 12, 12], ['AMZA02', false, 24, 24, 24]].sort((x, y) => d.lines.findIndex((l) => l.vendor_sku === x[0]) - d.lines.findIndex((l) => l.vendor_sku === y[0])));
    expect(res.body.details.find((x) => x.po === '3ABCDEF1').lines[0]).toMatchObject({ cancelled: true, accepted: 0 });
    expect(await counts()).toEqual({ pos: 0, items: 0 });
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM audit_log')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_sync_log')).rows[0].n).toBe(0);
  });

  test('the fixture creates the right POs and items', async () => {
    const res = await post(clerk, FIXTURE, false);
    expect(res.status).toBe(200);
    expect(res.body.dry_run).toBe(false);
    expect(res.body.created).toHaveLength(4);
    expect(await counts()).toEqual({ pos: 4, items: 5 });

    const po = await poRow('2QPOTJ2J');
    expect(po).toMatchObject({
      po_state: 'Acknowledged', vc_status: 'Confirmed', source: 'file', ship_to_party_id: 'YVR2', selling_party_id: '9ZMS5', freight_terms: 'Collect'
    });
    expect(po.vc_imported_at).not.toBeNull();
    expect(po.raw.source).toBe('vc_po_export');
    expect(po.raw.rows).toHaveLength(2);
    expect(await dayOf('po_date', '2QPOTJ2J')).toBe('2026-12-07');
    expect(await dayOf('ship_window_start', '2QPOTJ2J')).toBe('2026-12-07');
    expect(await dayOf('ship_window_end', '2QPOTJ2J')).toBe('2026-12-10');
    expect(await dayOf('cancel_deadline', '2QPOTJ2J')).toBe('2026-12-25');

    const [almond, maple] = await items('2QPOTJ2J');
    expect(maple).toMatchObject({
      item_seq: 'AMZA07', vendor_sku: 'AMZA07', asin: 'B08D93DLP9', external_id: '853814001578', external_id_type: 'UPC',
      availability: 'AC - Accepted: In stock', ordered_qty: 12, ordered_unit: 'Eaches', ordered_unit_size: 1, accepted_qty: 12,
      asn_qty: 12, received_qty: 0, cancelled_qty: 0, remaining_qty: 12, currency: 'CAD', expected_date: '2026-12-27',
      recipe_id: honey, format: '575g', unit_type: 'bag'
    });
    expect(maple.product_name).toMatch(/^MADE IN CANADA - Nature's Mix Maple Walnut Granola - Locally Made, Maple Walnut Granola, 575 Grams$/);
    expect(Number(maple.net_cost)).toBe(8.99);
    expect(almond).toMatchObject({ vendor_sku: 'AMZA02', ordered_qty: 24, recipe_id: null });

    // Out of stock line: accepted 0, all cancelled.
    const [oos] = await items('3ABCDEF1');
    expect(oos).toMatchObject({ availability: 'OS - Cancelled: Out of stock', ordered_qty: 12, accepted_qty: 0, cancelled_qty: 12, remaining_qty: 0, expected_date: null });
    // Real data has received above accepted: stored as given.
    const closed = await poRow('4XYZ7777');
    expect(closed.po_state).toBe('Closed');
    const [over] = await items('4XYZ7777');
    expect(over).toMatchObject({ accepted_qty: 12, received_qty: 24 });
    // Empty cells stay empty.
    expect((await poRow('5GFFREE1')).po_state).toBe('New');
    const [gf] = await items('5GFFREE1');
    expect(gf).toMatchObject({ ordered_qty: 6, accepted_qty: null, availability: null });

    expect(res.body.unmapped_skus.map((u) => u.vendor_sku)).toEqual(['AMZA02', 'AMZB02', 'AMZGFD01']);
    const { rows: audit } = await pool.query("SELECT action, after_state FROM audit_log WHERE entity = 'amazon_po'");
    expect(audit).toHaveLength(4);
    expect(audit.every((a) => a.action === 'CREATE' && a.after_state.source === 'vc_po_import')).toBe(true);
    const { rows: [log] } = await pool.query("SELECT ok, counts FROM amazon_sync_log WHERE kind = 'po_file_import'");
    expect(log.ok).toBe(true);
    expect(log.counts).toMatchObject({ pos: 4, lines: 5, cancelled_lines: 1, created: 4 });
  });

  test('re-import is idempotent and counts what changed', async () => {
    await post(clerk, FIXTURE, false);
    const before = await items('2QPOTJ2J');
    const again = await post(clerk, FIXTURE, false);
    expect(again.body.created).toEqual([]);
    expect(again.body.updated.map((u) => u.po)).toEqual(['2QPOTJ2J', '3ABCDEF1', '4XYZ7777', '5GFFREE1']);
    expect(again.body.updated.every((u) => u.changed.length === 0)).toBe(true);
    expect(await counts()).toEqual({ pos: 4, items: 5 });
    expect((await items('2QPOTJ2J')).map((i) => i.id)).toEqual(before.map((i) => i.id));

    // Amazon accepted less and received some: the PO and the line change, nothing is duplicated.
    const changed = FIXTURE.replace('Confirmed,"MADE IN CANADA - Nature\'s Mix Maple', 'Closed,"MADE IN CANADA - Nature\'s Mix Maple')
      .replace('AC - Accepted: In stock,12,12,12,0,0,12,YVR2', 'AC - Accepted: In stock,12,10,10,10,0,0,YVR2');
    const third = await post(clerk, changed, false);
    const u = third.body.updated.find((x) => x.po === '2QPOTJ2J');
    expect(u.changed).toEqual(expect.arrayContaining(['vc_status', 'po_state', 'items']));
    expect(await counts()).toEqual({ pos: 4, items: 5 });
    const [, maple] = await items('2QPOTJ2J');
    expect(maple).toMatchObject({ accepted_qty: 10, received_qty: 10, remaining_qty: 0 });
    const { rows: audit } = await pool.query("SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'amazon_po' AND action = 'UPDATE'");
    expect(audit[0].n).toBe(8);
  });

  test('a PO that came from the API gets the file fields and keeps its item ids and shipment', async () => {
    const { rows: [p] } = await pool.query(
      `INSERT INTO amazon_purchase_orders (po_number, po_state, ship_to_party_id, cancel_deadline, source, raw)
       VALUES ('2QPOTJ2J', 'New', 'YVR2', '2026-12-30T12:00:00Z', 'api', '{}') RETURNING id`
    );
    const { rows: [item] } = await pool.query(
      `INSERT INTO amazon_po_items (po_id, item_seq, vendor_sku, asin, ordered_qty, ordered_unit, ordered_unit_size, raw)
       VALUES ($1, '1', 'AMZA07', 'B08D93DLP9', 1, 'Cases', 12, '{}') RETURNING id`, [p.id]
    );
    const { rows: [extra] } = await pool.query(
      "INSERT INTO amazon_po_items (po_id, item_seq, vendor_sku, ordered_qty, raw) VALUES ($1, '2', 'NOT-IN-FILE', 5, '{}') RETURNING id", [p.id]
    );
    const { rows: [ship] } = await pool.query("INSERT INTO amazon_shipments (ship_to_party_id) VALUES ('YVR2') RETURNING id");
    await pool.query('INSERT INTO amazon_shipment_pos (amazon_shipment_id, po_id) VALUES ($1, $2)', [ship.id, p.id]);
    const { rows: [carton] } = await pool.query('INSERT INTO amazon_cartons (amazon_shipment_id, carton_number) VALUES ($1, 1) RETURNING id', [ship.id]);
    const { rows: [batch] } = await pool.query(
      "INSERT INTO production_batches (batch_number, recipe_id, production_date, bins_count, status) VALUES ('B-1', $1, '2026-12-01', 1, 'Released') RETURNING id", [honey]
    );
    await pool.query(
      `INSERT INTO amazon_carton_items (carton_id, po_item_id, batch_id, quantity, lot_number, stock_unit, stock_qty)
       VALUES ($1, $2, $3, 12, 'B-1', 'bag', 12)`, [carton.id, item.id, batch.id]
    );

    const res = await post(clerk, FIXTURE, false);
    expect(res.body.updated.find((u) => u.po === '2QPOTJ2J').changed).toEqual(expect.arrayContaining(['po_state', 'source', 'ship_window_start', 'items']));
    expect(res.body.created).not.toContain('2QPOTJ2J');

    const rows = await items('2QPOTJ2J');
    expect(rows.map((r) => r.vendor_sku).sort()).toEqual(['AMZA02', 'AMZA07', 'NOT-IN-FILE']);
    const kept = rows.find((r) => r.vendor_sku === 'AMZA07');
    expect(kept.id).toBe(item.id);                 // matched on the SKU: same id, no new item
    expect(kept.item_seq).toBe('1');
    expect(kept).toMatchObject({ ordered_qty: 12, ordered_unit: 'Eaches', accepted_qty: 12, recipe_id: honey });
    expect(rows.find((r) => r.vendor_sku === 'NOT-IN-FILE').id).toBe(extra.id); // never deleted
    expect((await poRow('2QPOTJ2J'))).toMatchObject({ id: p.id, source: 'file', po_state: 'Acknowledged' });
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_shipment_pos WHERE po_id = $1', [p.id])).rows[0].n).toBe(1);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_carton_items WHERE po_item_id = $1', [item.id])).rows[0].n).toBe(1);
  });

  test('an unknown status keeps the state and warns; a bad PO is skipped, the others import', async () => {
    await post(clerk, 'PO,Model number,ASIN,Requested quantity,Status,Ship-to location\nP-OK,AMZA07,B01,5,Confirmed,YYZ7\nP-ODD,AMZA07,B02,5,Pending review,YYZ7\n', false);
    expect((await poRow('P-ODD')).po_state).toBe('New');
    await pool.query("UPDATE amazon_purchase_orders SET po_state = 'Acknowledged' WHERE po_number = 'P-ODD'");
    const res = await post(clerk, 'PO,Model number,ASIN,Requested quantity,Status,Ship-to location\nP-ODD,AMZA07,B02,6,Pending review,YYZ7\nP-LONG,AMZA07,B03,abc,Confirmed,YYZ7\n', false);
    expect((await poRow('P-ODD')).po_state).toBe('Acknowledged');
    expect(res.body.warnings.join('|')).toMatch(/status "Pending review" is not known/);
    expect(res.body.warnings.join('|')).toMatch(/Requested quantity "abc" is not a whole number/);
    expect(res.body.skipped).toEqual([]);
    expect(res.body.created).toEqual(['P-LONG']);
  });

  test('a PO that fails is skipped with its reason and the rest still import', async () => {
    const csv = `PO,Model number,ASIN,Requested quantity,Status,Ship-to location,Currency\nP-A,AMZA07,B01,5,Confirmed,YYZ7,CAD\n${'P-TOO-LONG-'.repeat(8)},AMZA07,B01,5,Confirmed,YYZ7,CAD\nP-C,AMZA07,B01,5,Confirmed,YYZ7,CAD\n`;
    const res = await post(clerk, csv, false);
    expect(res.status).toBe(200);
    expect(res.body.created).toEqual(['P-A', 'P-C']);
    expect(res.body.skipped).toHaveLength(1);
    expect(res.body.skipped[0].po).toMatch(/^P-TOO-LONG-/);
    expect((await counts()).pos).toBe(2);
  });
});

describe('GET purchase orders and item map suggestions', () => {
  test('list and detail return the new columns; item map suggests formats without saving', async () => {
    await post(clerk, FIXTURE, false);
    const list = (await api().get('/api/amazon/purchase-orders').set(auth(clerk))).body;
    const po = list.find((p) => p.po_number === '2QPOTJ2J');
    expect(po).toMatchObject({ vc_status: 'Confirmed', source: 'file' });
    expect(po.vc_imported_at).not.toBeNull();
    const detail = (await api().get('/api/amazon/purchase-orders/2QPOTJ2J').set(auth(clerk))).body;
    expect(detail).toMatchObject({ vc_status: 'Confirmed', source: 'file' });
    expect(detail.items.find((i) => i.vendor_sku === 'AMZA07')).toMatchObject({
      product_name: expect.stringMatching(/Maple Walnut/), availability: 'AC - Accepted: In stock', asn_qty: 12, received_qty: 0, remaining_qty: 12, expected_date: '2026-12-27'
    });

    expect(Array.isArray((await api().get('/api/amazon/item-map').set(auth(admin))).body)).toBe(true); // unchanged shape
    const m = (await api().get('/api/amazon/item-map?unmapped=true').set(auth(admin))).body;
    expect(m.mappings.map((x) => x.vendor_sku)).toEqual(['AMZA07']);
    expect(m.unmapped.map((u) => [u.vendor_sku, u.suggested_format, u.suggested_unit_type])).toEqual([
      ['AMZA02', '575g', 'bag'], ['AMZB02', '312g', 'bag'], ['AMZGFD01', null, 'bag']
    ]);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM amazon_item_map')).rows[0].n).toBe(1); // suggestions are not saved
    expect((await api().get('/api/amazon/item-map?unmapped=true').set(auth(clerk))).status).toBe(403);
  });
});
