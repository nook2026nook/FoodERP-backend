// Per-user sidebar menu order: a display preference that never touches permissions.
const jwt = require('jsonwebtoken');
const { api, pool, resetDb, userToken } = require('./helpers');
const { hashPassword } = require('../utils/password');
const config = require('../config');

const auth = (token) => ({ Authorization: `Bearer ${token}` });
const put = (token, body) => api().put('/api/users/me/menu-order').set(auth(token)).send(body);
const me = async (token) => (await api().get('/api/auth/me').set(auth(token))).body;
const dbOrder = async (email) => (await pool.query('SELECT menu_order FROM users WHERE email = $1', [email])).rows[0].menu_order;

let admin; let guest; let clerk;
const EMAILS = { admin: 'administrator@test.local', guest: 'viewonlyguest@test.local', clerk: 'shippingclerk@test.local' };

beforeAll(async () => {
  await resetDb();
  admin = await userToken('Administrator');
  guest = await userToken('View-Only Guest');
  clerk = await userToken('Shipping Clerk');
});
afterAll(async () => { await pool.end(); });

test('a new user has no saved order: the default', async () => {
  expect((await me(guest)).menu_order).toBeNull();
});

test('save, then reload: the order comes back from /me and the database', async () => {
  const order = ['help', 'dashboard', 'reports', 'ready_to_ship'];
  const res = await put(guest, { menu_order: order });
  expect(res.status).toBe(200);
  expect(res.body).toEqual({ menu_order: order });
  expect((await me(guest)).menu_order).toEqual(order);
  expect(await dbOrder(EMAILS.guest)).toEqual(order);

  // Saving again replaces it; the Amazon sidebar entry can be ordered too.
  const next = ['amazon', 'shipping', 'dashboard'];
  expect((await put(clerk, { menu_order: next })).body.menu_order).toEqual(next);
  expect((await me(clerk)).menu_order).toEqual(next);
});

test('it is returned by login as well', async () => {
  await pool.query(
    "INSERT INTO users (email, password_hash, full_name, role, menu_order) VALUES ('login@test.local', $1, 'Login User', 'View-Only Guest', $2::jsonb)",
    [await hashPassword('a-long-test-password'), JSON.stringify(['help', 'dashboard'])]
  );
  const res = await api().post('/api/auth/login').send({ email: 'login@test.local', password: 'a-long-test-password' });
  expect(res.status).toBe(200);
  expect(res.body.user.menu_order).toEqual(['help', 'dashboard']);
  // The login token (what the API trusts) carries permissions only, not the order.
  const claims = jwt.decode(res.body.token);
  expect(claims).not.toHaveProperty('menu_order');
  expect(claims.allowedMenus).toEqual(res.body.user.allowedMenus);
  expect(claims.allowedMenus).not.toContain('shipping');
});

test('an empty array or null goes back to the default order', async () => {
  expect((await put(guest, { menu_order: [] })).body).toEqual({ menu_order: null });
  expect((await me(guest)).menu_order).toBeNull();
  expect(await dbOrder(EMAILS.guest)).toBeNull();

  await put(guest, { menu_order: ['help'] });
  expect((await put(guest, { menu_order: null })).body).toEqual({ menu_order: null });
  expect(await dbOrder(EMAILS.guest)).toBeNull();
});

test('only known menu ids, no duplicates, at most 50', async () => {
  const bad = async (body) => {
    const res = await put(guest, body);
    expect(res.status).toBe(400);
    return res;
  };
  await bad({ menu_order: ['dashboard', 'not_a_menu'] });
  await bad({ menu_order: ['dashboard', 'help', 'dashboard'] });
  await bad({ menu_order: Array(51).fill('dashboard') });
  await bad({ menu_order: 'dashboard' });
  await bad({ menu_order: [5] });
  await bad({});
  expect((await bad({ menu_order: ['help', 'help'] })).body.error).toBe('Invalid input');
  // Every permission menu id is accepted, once each.
  expect((await put(admin, { menu_order: [...config.menus].reverse() })).status).toBe(200);
  expect((await put(admin, { menu_order: [...config.menus, 'amazon'] })).status).toBe(200);
  // Nothing bad was stored.
  expect(await dbOrder(EMAILS.guest)).toBeNull();
});

test('only the logged-in user can change their own order', async () => {
  await put(clerk, { menu_order: ['shipping', 'dashboard'] });
  const { rows: [{ id: clerkId }] } = await pool.query('SELECT id FROM users WHERE email = $1', [EMAILS.clerk]);

  // Another user's id in the body or the path changes nothing of theirs.
  const viaBody = await put(guest, { menu_order: ['help'], user_id: clerkId, id: clerkId });
  expect(viaBody.status).toBe(200);
  expect(await dbOrder(EMAILS.clerk)).toEqual(['shipping', 'dashboard']);
  expect(await dbOrder(EMAILS.guest)).toEqual(['help']);
  const viaPath = await api().put(`/api/users/${clerkId}/menu-order`).set(auth(guest)).send({ menu_order: ['help'] });
  expect(viaPath.status).toBe(404);
  expect(await dbOrder(EMAILS.clerk)).toEqual(['shipping', 'dashboard']);

  // Not even an administrator edits someone else's through this endpoint.
  await put(admin, { menu_order: ['reports'] });
  expect(await dbOrder(EMAILS.clerk)).toEqual(['shipping', 'dashboard']);

  expect((await api().put('/api/users/me/menu-order').send({ menu_order: ['help'] })).status).toBe(401);
  expect((await api().put('/api/users/me/menu-order').set({ Authorization: 'Bearer nope' }).send({ menu_order: ['help'] })).status).toBe(401);
});

test('the order never changes permissions: unseen ids are kept but grant nothing', async () => {
  const before = await me(guest);
  expect(before.allowedMenus).not.toContain('shipping');
  // The guest puts menus they cannot open first.
  expect((await put(guest, { menu_order: ['shipping', 'recall', 'amazon', 'dashboard'] })).status).toBe(200);
  const after = await me(guest);
  expect(after.menu_order).toEqual(['shipping', 'recall', 'amazon', 'dashboard']);
  expect(after.allowedMenus).toEqual(before.allowedMenus);
  expect(after.role).toBe('View-Only Guest');
  // Still refused where the role has no access (shipping edits, QuickBooks mappings, user admin).
  expect((await api().get('/api/qbo/item-mappings').set(auth(guest))).status).toBe(403);
  expect((await api().get('/api/admin/users').set(auth(guest))).status).toBe(403);
  expect((await api().post('/api/amazon/shipments').set(auth(guest)).send({ po_numbers: ['X'] })).status).toBe(403);

  // And the other way: leaving a permitted menu out of the order does not remove it.
  await put(clerk, { menu_order: ['help'] });
  expect((await me(clerk)).allowedMenus).toContain('shipping');
  expect((await api().get('/api/qbo/item-mappings').set(auth(clerk))).status).toBe(200);
});
