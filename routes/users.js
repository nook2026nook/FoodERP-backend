const express = require('express');
const { z } = require('zod');
const config = require('../config');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
router.use(authenticate);

// Ids the sidebar can order: the permission menus (config.menus) plus 'amazon', the Amazon entry that
// shows for anyone with 'shipping'. Ordering an id the user cannot see is allowed and does nothing:
// the order is a display preference and never grants (or removes) access.
const SIDEBAR_MENU_IDS = [...config.menus, 'amazon'];

const menuOrderSchema = z.object({
  menu_order: z.array(z.enum(SIDEBAR_MENU_IDS)).max(50)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'Each menu id can appear only once' })
    .nullable()
});

// PUT /api/users/me/menu-order { menu_order: string[] | null } — only for the logged-in user (the id comes
// from the login token, never from the request). An empty array or null goes back to the default order.
router.put('/me/menu-order', async (req, res, next) => {
  try {
    const { menu_order: order } = menuOrderSchema.parse(req.body || {});
    const value = order && order.length ? JSON.stringify(order) : null;
    const { rows } = await req.db.query(
      'UPDATE users SET menu_order = $2::jsonb WHERE id = $1 AND active RETURNING menu_order', [req.user.id, value]
    );
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ menu_order: rows[0].menu_order });
  } catch (e) {
    if (e instanceof z.ZodError) return res.status(400).json({ error: 'Invalid input', details: e.errors });
    next(e);
  }
});

module.exports = router;
