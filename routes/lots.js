const express = require('express');
const { z } = require('zod');
const { authenticate, requireMenuAccess, requireEdit } = require('../middleware/auth');
const { logAudit } = require('../utils/audit');
const { withTransaction } = require('../db');

const router = express.Router();
router.use(authenticate, requireMenuAccess('receiving', 'ingredients_hub'));

// A day of slack for time zones ahead of the server.
const notFuture = (d) => d <= new Date(Date.now() + 86400000).toISOString().slice(0, 10);

const receiveSchema = z.object({
  supplier_id: z.string().uuid(),
  po_number: z.string().max(100).optional().nullable(),
  dock_temp: z.string().max(30).optional().nullable(),
  received_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(notFuture, 'Received date cannot be in the future').optional(),
  items: z.array(z.object({
    item_id: z.string().uuid(),
    lot_number: z.string().trim().min(1).max(100),
    packs_received: z.number().positive(),
    expiry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
    spec_doc_name: z.string().trim().max(255).optional().nullable(),
    spec_doc_size: z.string().trim().max(30).optional().nullable()
  })).min(1)
});

const editSchema = z.object({
  lot_number: z.string().trim().min(1).max(100).optional(),
  po_number: z.string().max(100).nullable().optional(),
  dock_temp: z.string().max(30).nullable().optional(),
  expiry_date: z.string().nullable().optional(),
  received_at: z.string().refine(notFuture, 'Received date cannot be in the future').optional(),
  remaining_quantity: z.number().min(0).optional()
});

router.get('/', async (req, res, next) => {
  try {
    const activeOnly = req.query.active_only === 'true';
    const params = [];
    let where = '';
    if (activeOnly) where = 'WHERE l.remaining_quantity > 0';
    if (req.query.item_id) { params.push(req.query.item_id); where += `${where ? ' AND' : 'WHERE'} l.item_id = $${params.length}`; }
    const { rows } = await req.db.query(
      `SELECT l.*, i.name AS item_name, i.item_code, i.category, i.unit_type,
              i.unit_pack_size, i.cost_per_pack, i.package_role,
              s.name AS supplier_name
         FROM warehouse_lots l
         JOIN master_items i ON i.id = l.item_id
         LEFT JOIN suppliers s ON s.id = l.supplier_id
         ${where}
        ORDER BY l.received_at DESC, l.created_at DESC`, params
    );
    res.json(rows);
  } catch (e) { next(e); }
});

// FIFO suggestion for a required quantity in the item's unit
router.get('/fifo', async (req, res, next) => {
  try {
    const { item_id, quantity } = z.object({
      item_id: z.string().uuid(),
      quantity: z.coerce.number().positive()
    }).parse(req.query);

    const { rows } = await req.db.query(
      `SELECT id, lot_number, remaining_quantity, expiry_date, received_at
         FROM warehouse_lots
        WHERE item_id = $1 AND remaining_quantity > 0
        ORDER BY received_at ASC, created_at ASC
        FOR UPDATE SKIP LOCKED`, [item_id]
    );

    let need = quantity;
    const allocations = [];
    for (const lot of rows) {
      if (need <= 0) break;
      const take = Math.min(Number(lot.remaining_quantity), need);
      if (take > 0) {
        allocations.push({ lot_id: lot.id, lot_number: lot.lot_number, quantity: Number(take.toFixed(4)) });
        need -= take;
      }
    }
    res.json({ allocations, shortfall: Number(Math.max(0, need).toFixed(4)) });
  } catch (e) {
    if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
    next(e);
  }
});

// POST /api/lots/receive — all rows validated; nothing silently skipped.
router.post('/receive', requireEdit('receiving'), async (req, res, next) => {
  try {
    const data = receiveSchema.parse(req.body);

    const result = await withTransaction(async (client) => {
      const created = [];

      // Lot numbers may repeat (across deliveries or items); each line becomes its own lot record.
      for (const line of data.items) {
        const item = await client.query(
          'SELECT id, name, unit_type, unit_pack_size FROM master_items WHERE id = $1', [line.item_id]
        );
        if (item.rows.length === 0) {
          const err = new Error(`Item not found for lot ${line.lot_number}`);
          err.status = 400; throw err;
        }
        const i = item.rows[0];
        const total = Number((line.packs_received * Number(i.unit_pack_size)).toFixed(4));

        // Same delivery line saved moments ago = a double click or retry, not a second delivery.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`lot:${line.item_id}:${line.lot_number}`]);
        const twin = await client.query(
          `SELECT 1 FROM warehouse_lots WHERE item_id = $1 AND supplier_id = $2 AND lot_number = $3 AND total_quantity = $4
              AND created_at > NOW() - INTERVAL '60 seconds' AND created_at <> NOW()`,
          [line.item_id, data.supplier_id, line.lot_number, total]);
        if (twin.rows.length) {
          const err = new Error(`Lot ${line.lot_number} was just received. If this is a second delivery, wait a minute and save again.`);
          err.status = 409; throw err;
        }

        const ins = await client.query(
          `INSERT INTO warehouse_lots
             (lot_number, item_id, supplier_id, po_number, dock_temp, packs_received,
              total_quantity, remaining_quantity, expiry_date, received_at, spec_doc_name, spec_doc_size)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8,COALESCE($9, CURRENT_DATE),$10,$11)
           RETURNING *`,
          [line.lot_number, line.item_id, data.supplier_id, data.po_number || null, data.dock_temp || null,
           line.packs_received, total, line.expiry_date || null, data.received_at || null,
           line.spec_doc_name || null, line.spec_doc_size || null]
        );
        await logAudit(client, req.user.id, 'CREATE', 'warehouse_lot', ins.rows[0].id, null, ins.rows[0], req.ip);
        created.push({ ...ins.rows[0], item_name: i.name, unit_type: i.unit_type });
      }
      return created;
    });

    res.status(201).json({ message: `Received ${result.length} lot(s)`, lots: result });
  } catch (e) {
    if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
    if (e.status) return res.status(e.status).json({ error: e.message });
    if (e.code === '23505') return res.status(409).json({ error: 'A lot with that lot number already exists for this item' });
    next(e);
  }
});

router.put('/:id', requireEdit('receiving'), async (req, res, next) => {
  try {
    const d = editSchema.parse(req.body);
    const map = {
      lot_number: 'lot_number', po_number: 'po_number', dock_temp: 'dock_temp',
      expiry_date: 'expiry_date', received_at: 'received_at', remaining_quantity: 'remaining_quantity'
    };
    const sets = []; const values = [];
    for (const [k, col] of Object.entries(map)) {
      if (d[k] !== undefined) { values.push(d[k] === '' ? null : d[k]); sets.push(`${col} = $${values.length}`); }
    }
    if (!sets.length) return res.status(400).json({ error: 'No fields to update' });

    values.push(req.params.id);
    const saved = await withTransaction(async (client) => {
      const { rows: [current] } = await client.query('SELECT * FROM warehouse_lots WHERE id = $1 FOR UPDATE', [req.params.id]);
      if (!current) { const err = new Error('Lot not found'); err.status = 404; throw err; }
      if (d.remaining_quantity !== undefined && d.remaining_quantity > Number(current.remaining_quantity)) {
        // Raising the balance may only undo a count correction, never exceed what production has not used.
        const { rows: [{ used }] } = await client.query(
          'SELECT COALESCE(SUM(quantity), 0) AS used FROM batch_lot_allocations WHERE lot_id = $1', [current.id]);
        const unused = Number((Number(current.total_quantity) - Number(used)).toFixed(4));
        if (d.remaining_quantity > unused + 0.0001) {
          const err = new Error(`Only ${Math.max(0, unused)} of this lot has not been used in production. To add stock, receive it as a new lot.`);
          err.status = 400; throw err;
        }
      }
      const { rows: [after] } = await client.query(
        `UPDATE warehouse_lots SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values
      );
      await logAudit(client, req.user.id, 'UPDATE', 'warehouse_lot', req.params.id, current, after, req.ip);
      return after;
    });
    res.json(saved);
  } catch (e) {
    if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
    if (e.status) return res.status(e.status).json({ error: e.message });
    if (e.code === '23505') return res.status(409).json({ error: 'A lot with that lot number already exists for this item' });
    next(e);
  }
});

router.delete('/:id', requireEdit('receiving_delete'), async (req, res, next) => {
  try {
    const before = await req.db.query('SELECT * FROM warehouse_lots WHERE id = $1', [req.params.id]);
    if (!before.rows.length) return res.status(404).json({ error: 'Lot not found' });

    const used = await req.db.query(
      'SELECT COUNT(*)::int AS n FROM batch_lot_allocations WHERE lot_id = $1', [req.params.id]
    );
    if (used.rows[0].n > 0) {
      return res.status(409).json({ error: 'This lot has been consumed by a production batch and cannot be deleted (traceability)' });
    }
    await req.db.query('DELETE FROM warehouse_lots WHERE id = $1', [req.params.id]);
    await logAudit(req.db, req.user.id, 'DELETE', 'warehouse_lot', req.params.id, before.rows[0], null, req.ip);
    res.json({ message: 'Lot deleted' });
  } catch (e) { next(e); }
});

module.exports = router;
