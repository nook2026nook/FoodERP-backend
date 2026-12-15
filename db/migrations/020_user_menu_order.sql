-- ============================================================================
-- FoodTrace ERP - 020: each user's own sidebar menu order
-- menu_order is a JSON array of menu ids in the order the user chose; NULL = the default order.
-- It is only a display preference: access is decided by allowed_menus / the role, never by this.
-- ============================================================================
ALTER TABLE users ADD COLUMN IF NOT EXISTS menu_order JSONB;
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_menu_order_check;
ALTER TABLE users ADD CONSTRAINT users_menu_order_check
    CHECK (menu_order IS NULL OR jsonb_typeof(menu_order) = 'array');
