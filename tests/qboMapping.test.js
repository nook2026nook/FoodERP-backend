// QuickBooks item mapping: edit / delete / re-apply to synced lines, unmap, and no silent "box" default.
const { api, pool, resetDb, userToken } = require('./helpers');
const { inferUnitType } = require('../utils/qboMapping');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
let admin; let clerk; let guest;
const ids = {};

const ITEM = 'ITEM-A08';
const NAME = '575 Case:AMZA08 - Superfood Granola with Quinoa 575g - Pack 12';

async function batch(number, date, boxes575, boxes312) {
  const { rows: [b] } = await pool.query(
    `INSERT INTO production_batches (batch_number, recipe_id, production_date, bins_count, status, packaged_at)
     VALUES ($1,$2,$3,2,'Released',NOW()) RETURNING id`, [number, ids.recipe, date]
  );
  await pool.query('INSERT INTO batch_packaging (batch_id, boxes_575g, boxes_312g) VALUES ($1,$2,$3)', [b.id, boxes575, boxes312]);
  return b.id;
}
// An invoice line as the sync stores it: the QuickBooks item, plus whatever product the mapping gave it.
async function qboLine(invoice, qboItemId, quantity, product = {}) {
  const { rows: [s] } = await pool.query(
    `INSERT INTO shipments (invoice_number, customer_name, shipped_at, source, qbo_invoice_id)
     VALUES ($1,'Amazon.ca','2026-12-01','QuickBooks API',$2) RETURNING id`, [invoice, `qbo-${invoice}`]
  );
  const { rows: [l] } = await pool.query(
    `INSERT INTO shipment_lines (shipment_id, quantity, qbo_line_id, qbo_item_id, product_description, recipe_id, format, unit_type)
     VALUES ($1,$2,'1',$3,$4,$5,$6,$7) RETURNING id`,
    [s.id, quantity, qboItemId, NAME, product.recipe_id || null, product.format || null, product.unit_type || null]
  );
  return l.id;
}
const lineRow = async (id) => (await pool.query('SELECT recipe_id, format, unit_type, allocation_status, product_description FROM shipment_lines WHERE id = $1', [id])).rows[0];
const stock = async (batchId, format) => {
  const { rows: [r] } = await pool.query('SELECT boxes_on_hand FROM batch_finished_stock WHERE batch_id = $1 AND format = $2', [batchId, format]);
  return Number(r.boxes_on_hand);
};
const audit = async (action, entity = 'qbo_item_map') => (await pool.query(
  'SELECT entity_id, before_state, after_state FROM audit_log WHERE action = $1 AND entity = $2 ORDER BY created_at', [action, entity]
)).rows;

beforeAll(async () => {
  await resetDb();
  await pool.query('DELETE FROM qbo_item_map');
  admin = await userToken('Administrator');
  clerk = await userToken('Shipping Clerk');
  guest = await userToken('View-Only Guest');
  ids.recipe = (await pool.query("INSERT INTO recipes (name) VALUES ('Superfood Granola with Quinoa') RETURNING id")).rows[0].id;
  ids.b575 = await batch('SF-575', '2026-11-01', 10, 0);
  ids.b312 = await batch('SF-312', '2026-11-02', 0, 5);
});
afterAll(async () => { await pool.end(); });

test('box or bag is only suggested when the name is clear', () => {
  expect(inferUnitType(NAME)).toBe('box');
  expect(inferUnitType('575 Case:Honey Almond 575 Grams')).toBe('box');
  expect(inferUnitType('Honey Almond 12 Pack')).toBe('box');
  expect(inferUnitType('Bag:Honey Almond 575g')).toBe('bag');
  expect(inferUnitType('Single serve oats')).toBe('bag');
  expect(inferUnitType('Pack 12 bags')).toBeNull(); // says both
  expect(inferUnitType('Gift Basket')).toBeNull();
  expect(inferUnitType(null)).toBeNull();
});

test('a new mapping needs a unit type; it never defaults to box', async () => {
  const body = { qbo_item_id: ITEM, qbo_item_name: NAME, recipe_id: ids.recipe, format: '312g' };
  let res = await api().post('/api/qbo/item-mappings').set(auth(admin)).send(body);
  expect(res.status).toBe(400);
  expect(JSON.stringify(res.body.details)).toMatch(/Choose box or bag/);

  // The client's mistake: the 575g case saved as 312g.
  res = await api().post('/api/qbo/item-mappings').set(auth(admin)).send({ ...body, unit_type: 'box' });
  expect(res.status).toBe(201);
  ids.map = res.body.mapping.id;
  expect(res.body).toMatchObject({ lines_to_update: 0, lines_needing_unmap: 0 });
});

test('edit the wrong mapping: every field, validated, audited old -> new; synced lines are not touched yet', async () => {
  // Invoice lines synced under the wrong mapping: no 312g stock for 1529, 312g stock taken for 1530.
  ids.open = await qboLine('1529', ITEM, 4, { recipe_id: ids.recipe, format: '312g', unit_type: 'box' });
  ids.held = await qboLine('1530', ITEM, 2, { recipe_id: ids.recipe, format: '312g', unit_type: 'box' });
  ids.other = await qboLine('1531', 'ITEM-OTHER', 1, { recipe_id: ids.recipe, format: '312g', unit_type: 'box' });
  expect((await api().post(`/api/shipments/lines/${ids.held}/allocate`).set(auth(admin)).send({ batch_id: ids.b312 })).status).toBe(200);
  expect(await stock(ids.b312, '312g')).toBe(3);

  expect((await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(guest)).send({ format: '575g' })).status).toBe(403);
  expect((await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin)).send({})).status).toBe(400);
  expect((await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin)).send({ format: '300g' })).status).toBe(400);
  expect((await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin)).send({ unit_type: 'pallet' })).status).toBe(400);
  expect((await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin)).send({ recipe_id: '00000000-0000-4000-8000-000000000000' })).status).toBe(400);
  expect((await api().put('/api/qbo/item-mappings/00000000-0000-4000-8000-000000000000').set(auth(admin)).send({ format: '575g' })).status).toBe(404);

  const res = await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(clerk)).send({ format: '575g' });
  expect(res.status).toBe(200);
  expect(res.body.mapping).toMatchObject({ format: '575g', unit_type: 'box', qbo_item_id: ITEM });
  expect(res.body).toMatchObject({ lines_to_update: 1, lines_needing_unmap: 1 });
  expect(await lineRow(ids.open)).toMatchObject({ format: '312g' });

  const [entry] = await audit('UPDATE');
  expect(entry.entity_id).toBe(ids.map);
  expect(entry.before_state).toMatchObject({ format: '312g', unit_type: 'box' });
  expect(entry.after_state).toMatchObject({ format: '575g', unit_type: 'box' });

  // Recipe and unit type are editable too.
  const bag = await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin)).send({ unit_type: 'bag' });
  expect(bag.body.mapping.unit_type).toBe('bag');
  expect((await api().put(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin)).send({ unit_type: 'box' })).body.mapping.unit_type).toBe('box');
  expect((await audit('UPDATE'))).toHaveLength(3);
});

test('dry run changes nothing and lists what would change and what needs unmap first', async () => {
  const before = await pool.query('SELECT id, recipe_id, format, unit_type, allocation_status FROM shipment_lines ORDER BY id');
  const res = await api().post(`/api/qbo/item-mappings/${ids.map}/reapply?dryRun=true`).set(auth(clerk)).send({});
  expect(res.status).toBe(200);
  expect(res.body.dry_run).toBe(true);
  expect(res.body.counts).toMatchObject({ lines: 2, to_update: 1, updated: 0, needs_unmap_first: 1 });
  expect(res.body.changes).toEqual([expect.objectContaining({ line_id: ids.open, invoice_number: '1529', quantity: 4 })]);
  expect(res.body.changes[0].from).toBe('Superfood Granola with Quinoa 312g box');
  expect(res.body.changes[0].to).toBe('Superfood Granola with Quinoa 575g box');
  expect(res.body.needs_unmap_first).toEqual([expect.objectContaining({ line_id: ids.held, invoice_number: '1530', current_product: 'Superfood Granola with Quinoa 312g box' })]);
  expect(res.body.needs_unmap_first[0].shipment_id).toBeTruthy();

  const after = await pool.query('SELECT id, recipe_id, format, unit_type, allocation_status FROM shipment_lines ORDER BY id');
  expect(after.rows).toEqual(before.rows);
  expect(await audit('QBO_REAPPLY')).toHaveLength(0);
  // The alias path from the spec works too.
  expect((await api().post(`/api/qbo/item-map/${ids.map}/reapply?dryRun=true`).set(auth(admin)).send({})).body.counts.to_update).toBe(1);
  expect((await api().post(`/api/qbo/item-mappings/${ids.map}/reapply?dryRun=maybe`).set(auth(admin)).send({})).status).toBe(400);
});

test('re-apply updates unallocated lines only, allocates them, and reports the allocated one', async () => {
  const res = await api().post(`/api/qbo/item-mappings/${ids.map}/reapply`).set(auth(clerk)).send({});
  expect(res.status).toBe(200);
  expect(res.body.counts).toMatchObject({ lines: 2, updated: 1, allocated: 1, still_open: 0, needs_unmap_first: 1 });

  expect(await lineRow(ids.open)).toEqual({
    recipe_id: ids.recipe, format: '575g', unit_type: 'box', allocation_status: 'allocated', product_description: NAME
  });
  expect(await stock(ids.b575, '575g')).toBe(6); // 4 boxes of 575g taken
  // The allocated line and the other item's line are untouched.
  expect(await lineRow(ids.held)).toMatchObject({ format: '312g', allocation_status: 'allocated' });
  expect(await lineRow(ids.other)).toMatchObject({ format: '312g', allocation_status: 'unallocated' });
  expect(await stock(ids.b312, '312g')).toBe(3);

  const lines = await audit('QBO_REAPPLY_MAPPING', 'shipment_line');
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({ entity_id: ids.open });
  expect(lines[0].before_state).toMatchObject({ format: '312g' });
  expect(lines[0].after_state).toMatchObject({ format: '575g', allocation_status: 'allocated' });
  expect(await audit('QBO_REAPPLY')).toHaveLength(1);

  // Running it again changes nothing.
  const again = await api().post(`/api/qbo/item-mappings/${ids.map}/reapply`).set(auth(admin)).send({});
  expect(again.body.counts).toMatchObject({ unchanged: 1, updated: 0, needs_unmap_first: 1 });
});

test('unmap a line with stock: its allocations go back, then re-apply fixes it', async () => {
  expect((await api().post(`/api/shipments/lines/${ids.held}/unmap`).set(auth(guest)).send({})).status).toBe(403);
  const res = await api().post(`/api/shipments/lines/${ids.held}/unmap`).set(auth(clerk)).send({});
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ removed: 1, product_reset: false });
  expect(await stock(ids.b312, '312g')).toBe(5);               // stock is back
  expect(await lineRow(ids.held)).toMatchObject({ format: '312g', allocation_status: 'unallocated' });

  const fixed = await api().post(`/api/qbo/item-mappings/${ids.map}/reapply`).set(auth(clerk)).send({});
  expect(fixed.body.counts).toMatchObject({ updated: 1, allocated: 1, needs_unmap_first: 0 });
  expect(await lineRow(ids.held)).toMatchObject({ format: '575g', unit_type: 'box', allocation_status: 'allocated' });
  expect(await stock(ids.b575, '575g')).toBe(4);
  expect(await stock(ids.b312, '312g')).toBe(5);
  expect((await audit('UNMAP_LINE', 'shipment_line'))).toHaveLength(1);
});

test('unmap with reset_product forgets the product (QuickBooks lines only)', async () => {
  const res = await api().post(`/api/shipments/lines/${ids.held}/unmap`).set(auth(admin)).send({ reset_product: true });
  expect(res.body).toEqual({ removed: 1, product_reset: true });
  expect(await lineRow(ids.held)).toMatchObject({ recipe_id: null, format: null, unit_type: null, allocation_status: 'unallocated' });
  expect(await stock(ids.b575, '575g')).toBe(6);

  const { rows: [manual] } = await pool.query(
    `INSERT INTO shipments (invoice_number, customer_name, shipped_at, source) VALUES ('M-1','Shop','2026-12-02','Manual') RETURNING id`
  );
  const { rows: [m] } = await pool.query(
    `INSERT INTO shipment_lines (shipment_id, quantity, recipe_id, format, unit_type) VALUES ($1,1,$2,'575g','box') RETURNING id`, [manual.id, ids.recipe]
  );
  const refused = await api().post(`/api/shipments/lines/${m.id}/unmap`).set(auth(admin)).send({ reset_product: true });
  expect(refused.status).toBe(409);
  expect((await api().post('/api/shipments/lines/00000000-0000-4000-8000-000000000000/unmap').set(auth(admin)).send({})).status).toBe(404);
});

test('mapping a line to a batch never silently assumes box', async () => {
  const unclear = await qboLine('1600', 'ITEM-UNCLEAR', 1);
  await pool.query("UPDATE shipment_lines SET product_description = 'Gift Basket' WHERE id = $1", [unclear]);
  let res = await api().put(`/api/shipments/lines/${unclear}/batch`).set(auth(admin)).send({ batch_id: ids.b575, format: '575g' });
  expect(res.status).toBe(400);
  expect(res.body.error).toMatch(/Choose box or single bag/);
  expect(await lineRow(unclear)).toMatchObject({ recipe_id: null, unit_type: null });

  // Chosen by the user, it is used and remembered as chosen.
  res = await api().put(`/api/shipments/lines/${unclear}/batch`).set(auth(admin)).send({ batch_id: ids.b575, format: '575g', unit_type: 'bag' });
  expect(res.status).toBe(200);
  expect((await pool.query("SELECT unit_type FROM qbo_item_map WHERE qbo_item_id = 'ITEM-UNCLEAR'")).rows[0].unit_type).toBe('bag');

  // A name that says "Case" / "Pack 12" is a box without being asked.
  const clear = await qboLine('1601', 'ITEM-CLEAR', 1);
  res = await api().put(`/api/shipments/lines/${clear}/batch`).set(auth(admin)).send({ batch_id: ids.b575, format: '575g' });
  expect(res.status).toBe(200);
  expect(await lineRow(clear)).toMatchObject({ unit_type: 'box' });
});

test('delete a mapping: audited, lines keep their product, admin or shipping clerk only', async () => {
  expect((await api().delete(`/api/qbo/item-mappings/${ids.map}`).set(auth(guest))).status).toBe(403);
  const res = await api().delete(`/api/qbo/item-mappings/${ids.map}`).set(auth(clerk));
  expect(res.status).toBe(200);
  expect(res.body.lines_with_this_item).toBe(2);
  expect((await pool.query('SELECT 1 FROM qbo_item_map WHERE id = $1', [ids.map])).rowCount).toBe(0);
  expect(await lineRow(ids.open)).toMatchObject({ format: '575g', allocation_status: 'allocated' });

  const [entry] = await audit('DELETE');
  expect(entry).toMatchObject({ entity_id: ids.map });
  expect(entry.before_state).toMatchObject({ qbo_item_id: ITEM, format: '575g' });
  expect(entry.after_state).toBeNull();
  expect((await api().delete(`/api/qbo/item-mappings/${ids.map}`).set(auth(admin))).status).toBe(404);
  expect((await api().post(`/api/qbo/item-mappings/${ids.map}/reapply`).set(auth(admin)).send({})).status).toBe(404);
});
