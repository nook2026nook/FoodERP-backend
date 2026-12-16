const express = require('express');
const crypto = require('crypto');
const { z } = require('zod');
const config = require('../config');
const { authenticate, requireAdmin, requireMenuAccess, requireEdit } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const qboClient = require('../utils/qboClient');
const { syncInvoices, applyMappings, configuredStartDate, configuredEndDate, setStartDate } = require('../utils/qboSync');
const { inferUnitType, reapplyMapping } = require('../utils/qboMapping');
const { withTransaction } = require('../db');
const { httpError } = require('../utils/stock');

const router = express.Router();
const STATE_TTL_MS = 10 * 60 * 1000;

function handleError(e, res, next) {
  if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
  if (e.status) return res.status(e.status).json({ error: e.message });
  if (e.code === '23503') return res.status(400).json({ error: 'Recipe not found' });
  return next(e);
}

const backToApp = (params) => `${config.frontendUrl}/?${new URLSearchParams(params)}`;

// GET /api/qbo/callback — Intuit redirects the admin's browser here after consent.
// No JWT on this request, so the one-time `state` from /connect-url is what proves it.
router.get('/callback', async (req, res) => {
  try {
    const { rows } = await req.db.query("SELECT value FROM app_settings WHERE key = 'qbo_oauth_state'");
    const saved = rows[0] ? JSON.parse(rows[0].value) : null;
    const given = Buffer.from(String(req.query.state || ''));
    const expected = Buffer.from(String(saved?.state || ''));
    const valid = saved && Date.now() < saved.expires_at
      && given.length === expected.length && crypto.timingSafeEqual(given, expected);
    const expired = () => res.redirect(backToApp({ qbo: 'error', message: 'The connection link expired or was already used. Try Connect again.' }));
    if (!valid) return expired();
    // Used up only by the matching state, so a stranger's request can't cancel a pending connect.
    const used = await req.db.query("DELETE FROM app_settings WHERE key = 'qbo_oauth_state' AND value = $1", [rows[0].value]);
    if (!used.rowCount) return expired();
    if (req.query.error) return res.redirect(backToApp({ qbo: 'error', message: `QuickBooks: ${req.query.error}` }));

    const realmId = await qboClient.exchangeCode(req.db, req.originalUrl, req.query.realmId);
    await logAudit(req.db, saved.user_id, 'QBO_CONNECT', 'qbo', realmId, null, { realmId, environment: config.qbo.environment }, req.ip);
    return res.redirect(backToApp({ qbo: 'connected' }));
  } catch (e) {
    return res.redirect(backToApp({ qbo: 'error', message: e.message || 'QuickBooks connection failed' }));
  }
});

// Intuit opens these in the user's browser (app Launch / Connect / Disconnect URLs in the
// Intuit Developer portal, or the app card in QuickBooks). A browser visit carries no JWT, so
// without these it hit `authenticate` and showed {"error":"Authentication required"}.
// They only send the user to the app; connecting and disconnecting still need an admin login.
router.get(['/launch', '/connect'], (req, res) => res.redirect(backToApp({ qbo: 'launch' })));
router.get('/disconnect', (req, res) => res.redirect(backToApp({ qbo: 'disconnected' })));

router.use(authenticate);

// GET /api/qbo/status — connection, last sync and how many lines need attention.
router.get('/status', requireMenuAccess('shipping'), async (req, res, next) => {
  try {
    const conn = await qboClient.connection(req.db);
    const summary = await req.db.query("SELECT value, updated_at FROM app_settings WHERE key = 'qbo_last_sync_summary'");
    const open = await req.db.query(
      `SELECT COUNT(*) FILTER (WHERE l.recipe_id IS NULL)::int AS unmapped,
              COUNT(*) FILTER (WHERE l.recipe_id IS NOT NULL)::int AS short
         FROM shipment_lines l WHERE l.allocation_status <> 'allocated' AND l.qbo_item_id IS NOT NULL`
    );
    res.json({
      configured: qboClient.isConfigured(),
      environment: config.qbo.environment,
      connected: Boolean(conn),
      realm_id: conn?.realm_id || null,
      refresh_expires_at: conn?.refresh_token_expires_at || null,
      last_sync_at: conn?.last_sync_at || null,
      sync_start_date: await configuredStartDate(req.db),
      sync_end_date: await configuredEndDate(req.db),
      last_sync_summary: summary.rows[0] ? JSON.parse(summary.rows[0].value) : null,
      open_lines: open.rows[0]
    });
  } catch (e) { next(e); }
});

// POST /api/qbo/connect-url (admin) — one-time state, then the browser goes to Intuit.
router.post('/connect-url', requireAdmin, async (req, res, next) => {
  try {
    const state = crypto.randomBytes(24).toString('hex');
    const url = qboClient.authorizeUri(state);
    await req.db.query(
      `INSERT INTO app_settings (key, value) VALUES ('qbo_oauth_state', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [JSON.stringify({ state, user_id: req.user.id, expires_at: Date.now() + STATE_TTL_MS })]
    );
    res.json({ url });
  } catch (e) { handleError(e, res, next); }
});

router.post('/disconnect', requireAdmin, async (req, res, next) => {
  try {
    await qboClient.disconnect(req.db);
    await logAudit(req.db, req.user.id, 'QBO_DISCONNECT', 'qbo', null, null, null, req.ip);
    res.json({ message: 'QuickBooks disconnected' });
  } catch (e) { handleError(e, res, next); }
});

// POST /api/qbo/sync-invoices (admin, shipping clerk)
router.post('/sync-invoices', requireEdit('shipping'), async (req, res, next) => {
  try {
    const summary = await syncInvoices(req.db, qboClient.api(req.db), { userId: req.user.id });
    await logAudit(req.db, req.user.id, 'QBO_SYNC', 'qbo', null, null, {
      created: summary.created, unmapped: summary.unmapped, removed: summary.removed, errors: summary.errors.length
    }, req.ip);
    res.json(summary);
  } catch (e) { handleError(e, res, next); }
});

// PUT /api/qbo/sync-start-date (admin) — only invoices dated on/after start_date (and, if set,
// on/before end_date) are pulled.
router.put('/sync-start-date', requireAdmin, async (req, res, next) => {
  try {
    const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
    const d = z.object({
      start_date: isoDate.nullable(),
      end_date: isoDate.nullable().optional().default(null),
      remove_earlier: z.boolean().optional().default(false)
    }).refine(v => !v.start_date || !v.end_date || v.end_date >= v.start_date, {
      message: 'The "to" date must be on or after the "from" date', path: ['end_date']
    }).parse(req.body);
    const before = { start_date: await configuredStartDate(req.db), end_date: await configuredEndDate(req.db) };
    const result = await setStartDate(req.db, d.start_date, {
      endDate: d.end_date, removeEarlier: d.remove_earlier, userId: req.user.id
    });
    await logAudit(req.db, req.user.id, 'UPDATE', 'qbo_sync_start_date', null, before,
      { start_date: result.start_date, end_date: result.end_date, removed: result.removed }, req.ip);
    res.json(result);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/qbo/items (admin) — QuickBooks products and services, for mapping.
router.get('/items', requireAdmin, async (req, res, next) => {
  try {
    const api = qboClient.api(req.db);
    const items = [];
    for (let start = 1; ; start += 1000) {
      const page = (await api.query(`SELECT * FROM Item STARTPOSITION ${start} MAXRESULTS 1000`)).Item || [];
      items.push(...page);
      if (page.length < 1000) break;
    }
    res.json(items
      .filter(i => i.Type !== 'Category')
      .map(i => ({
        id: String(i.Id), name: i.FullyQualifiedName || i.Name, type: i.Type, sku: i.Sku || null, active: i.Active !== false, unit_price: i.UnitPrice ?? null,
        // Only when the name clearly says Case / Pack 12 (box) or Bag / Single (bag); otherwise null: the user must choose.
        suggested_unit_type: inferUnitType(i.FullyQualifiedName || i.Name)
      }))
      .sort((a, b) => a.name.localeCompare(b.name)));
  } catch (e) { handleError(e, res, next); }
});

// Item mappings: QuickBooks product -> recipe + format + bag/box.
// Read: anyone on the Shipping page. Edit, delete and re-apply: Administrator or Shipping Clerk.
const uuid = z.string().uuid();
const mappingFields = {
  recipe_id: uuid,
  format: z.enum(['575g', '312g']),
  // Required: a mapping never defaults to box (a wrong default counted bags as boxes of 12).
  unit_type: z.enum(['box', 'bag'], { errorMap: () => ({ message: 'Choose box or bag' }) })
};
const mappingPatchSchema = z.object({
  recipe_id: mappingFields.recipe_id.optional(),
  format: mappingFields.format.optional(),
  unit_type: mappingFields.unit_type.optional(),
  qbo_item_name: z.string().trim().min(1).max(255).optional()
}).refine((d) => Object.keys(d).length > 0, { message: 'Nothing to change' });

router.get('/item-mappings', requireMenuAccess('shipping'), async (req, res, next) => {
  try {
    const { rows } = await req.db.query(
      `SELECT m.*, r.name AS recipe_name FROM qbo_item_map m JOIN recipes r ON r.id = m.recipe_id
        ORDER BY m.qbo_item_name`
    );
    res.json(rows);
  } catch (e) { next(e); }
});

// What changing a mapping means for invoice lines already synced (nothing is changed).
const staleLines = async (db, id) => {
  const { counts, needs_unmap_first: held } = await reapplyMapping(db, id, { dryRun: true });
  return { lines_to_update: counts.to_update, lines_needing_unmap: held.length };
};

router.post('/item-mappings', requireAdmin, async (req, res, next) => {
  try {
    const d = z.object({
      qbo_item_id: z.string().min(1).max(100),
      qbo_item_name: z.string().min(1).max(255),
      ...mappingFields
    }).parse(req.body);
    const mapping = await withTransaction(async (client) => {
      const { rows: [before] } = await client.query('SELECT * FROM qbo_item_map WHERE qbo_item_id = $1 FOR UPDATE', [d.qbo_item_id]);
      const { rows } = await client.query(
        `INSERT INTO qbo_item_map (qbo_item_id, qbo_item_name, recipe_id, format, unit_type)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (qbo_item_id) DO UPDATE SET qbo_item_name = EXCLUDED.qbo_item_name, recipe_id = EXCLUDED.recipe_id,
           format = EXCLUDED.format, unit_type = EXCLUDED.unit_type, updated_at = NOW()
         RETURNING *`,
        [d.qbo_item_id, d.qbo_item_name, d.recipe_id, d.format, d.unit_type]
      );
      await logAudit(client, req.user.id, 'UPSERT', 'qbo_item_map', rows[0].id, before || null, rows[0], req.ip);
      return rows[0];
    });
    // Lines that arrived before this mapping existed are mapped and allocated now.
    const applied = await applyMappings(req.db, req.user.id);
    // Lines synced under an earlier version of this mapping are not touched: say how many.
    res.status(201).json({ mapping, applied, ...(await staleLines(req.db, mapping.id)) });
  } catch (e) { handleError(e, res, next); }
});

// PUT /api/qbo/item-mappings/:id { recipe_id?, format?, unit_type?, qbo_item_name? } — fix a wrong mapping.
// Lines already synced keep their product until POST .../reapply; the reply says how many differ.
router.put('/item-mappings/:id', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const d = mappingPatchSchema.parse(req.body || {});
    const mapping = await withTransaction(async (client) => {
      const { rows: [before] } = await client.query('SELECT * FROM qbo_item_map WHERE id = $1 FOR UPDATE', [id]);
      if (!before) throw httpError(404, 'Mapping not found');
      const next = { ...before, ...d };
      const { rows: [after] } = await client.query(
        `UPDATE qbo_item_map SET recipe_id = $2, format = $3, unit_type = $4, qbo_item_name = $5, updated_at = NOW()
          WHERE id = $1 RETURNING *`,
        [id, next.recipe_id, next.format, next.unit_type, next.qbo_item_name]
      );
      await logAudit(client, req.user.id, 'UPDATE', 'qbo_item_map', id, before, after, req.ip);
      return after;
    });
    res.json({ mapping, ...(await staleLines(req.db, id)) });
  } catch (e) { handleError(e, res, next); }
});

// DELETE /api/qbo/item-mappings/:id — lines already synced keep their product and allocation.
router.delete('/item-mappings/:id', requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const removed = await withTransaction(async (client) => {
      const { rows } = await client.query('DELETE FROM qbo_item_map WHERE id = $1 RETURNING *', [id]);
      if (!rows.length) throw httpError(404, 'Mapping not found');
      const { rows: [{ n }] } = await client.query('SELECT COUNT(*)::int AS n FROM shipment_lines WHERE qbo_item_id = $1', [rows[0].qbo_item_id]);
      await logAudit(client, req.user.id, 'DELETE', 'qbo_item_map', id, rows[0], null, req.ip);
      return { mapping: rows[0], lines: n };
    });
    res.json({
      message: 'Mapping removed; lines already synced keep their product and allocation',
      lines_with_this_item: removed.lines
    });
  } catch (e) { handleError(e, res, next); }
});

// POST /api/qbo/item-mappings/:id/reapply[?dryRun=true] (also /item-map/:id/reapply) — put the corrected mapping on the
// invoice lines synced from this QuickBooks item. Lines with no stock allocated are updated (recipe, size, unit, name)
// and allocated oldest batch first; lines that already have allocations are returned as needs_unmap_first.
router.post(['/item-mappings/:id/reapply', '/item-map/:id/reapply'], requireEdit('shipping'), async (req, res, next) => {
  try {
    const id = uuid.parse(req.params.id);
    const { dryRun } = z.object({ dryRun: z.enum(['true', 'false']).optional() }).parse(req.query);
    const result = await reapplyMapping(req.db, id, { dryRun: dryRun === 'true', userId: req.user.id, ip: req.ip });
    if (!result.dry_run) {
      await logAudit(req.db, req.user.id, 'QBO_REAPPLY', 'qbo_item_map', id, null,
        { updated: result.counts.updated, allocated: result.counts.allocated, needs_unmap_first: result.counts.needs_unmap_first }, req.ip);
    }
    res.json(result);
  } catch (e) { handleError(e, res, next); }
});

// GET /api/qbo/sync-log (admin) — recent sync runs and per-invoice failures.
router.get('/sync-log', requireAdmin, async (req, res, next) => {
  try {
    const { rows } = await req.db.query('SELECT * FROM qbo_sync_log ORDER BY created_at DESC LIMIT 100');
    res.json(rows);
  } catch (e) { next(e); }
});

module.exports = router;
