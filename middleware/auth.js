const jwt = require('jsonwebtoken');
const config = require('../config');

const ROLE_DEFAULT_MENUS = {
  Administrator: config.menus,
  'Production Operator': ['dashboard', 'ingredients_hub', 'receiving', 'recipes', 'production_planning', 'production', 'ready_to_ship', 'reports', 'wastage', 'future_forecast', 'help'],
  'Quality Assurance (QA)': ['dashboard', 'ingredients_hub', 'recipes', 'production', 'ready_to_ship', 'reports', 'wastage', 'recall', 'help'],
  'Shipping Clerk': ['dashboard', 'ready_to_ship', 'shipping', 'reports', 'recall', 'help'],
  'View-Only Guest': ['dashboard', 'ingredients_hub', 'ready_to_ship', 'reports', 'help'],
  'Custom Staff': ['dashboard', 'help'] // read-only by default (Question #5)
};

const ROLE_CAN_EDIT = {
  'ingredients_hub': ['Administrator', 'Production Operator'],
  receiving: ['Administrator', 'Production Operator'],
  // Deleting a received lot is an Administrator action (lots feed the recall trail)
  receiving_delete: ['Administrator'],
  recipes: ['Administrator', 'Production Operator'],
  production: ['Administrator', 'Production Operator'],
  // Saving / finalizing production plans (v60 Production Planning)
  production_planning: ['Administrator', 'Production Operator'],
  // QA hold / release of batches (DECISIONS.md #23)
  quality: ['Administrator', 'Quality Assurance (QA)'],
  shipping: ['Administrator', 'Shipping Clerk'],
  qbo: ['Administrator'],
  users: ['Administrator']
};

function resolveUserAllowedMenus(user) {
  if (user.role === 'Administrator') return config.menus;
  const menus = Array.isArray(user.allowed_menus) && user.allowed_menus.length > 0
    ? [...user.allowed_menus]
    : [...(ROLE_DEFAULT_MENUS[user.role] || ['dashboard'])];
  // Production Planning (v60) came after custom menu lists were saved: anyone who
  // can open Production also gets Planning, placed just before it.
  if (menus.includes('production') && !menus.includes('production_planning')) {
    menus.splice(menus.indexOf('production'), 0, 'production_planning');
  }
  return menus;
}

async function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  let decoded;
  try {
    decoded = jwt.verify(header.slice(7), config.jwtSecret);
  } catch (err) {
    // 401 for both missing and expired tokens; 403 is reserved for permissions.
    return res.status(401).json({ error: err.name === 'TokenExpiredError' ? 'Session expired' : 'Invalid token' });
  }
  try {
    // The account is read on every request: disabling or re-roling a user applies at once, not at token expiry.
    const { rows: [u] } = await req.db.query('SELECT role, allowed_menus, active FROM users WHERE id = $1', [decoded.id]);
    if (!u || !u.active) return res.status(401).json({ error: 'This account is disabled' });
    req.user = { ...decoded, role: u.role, allowedMenus: resolveUserAllowedMenus(u) };
    // First login with a temporary password: only the password change is allowed.
    const path = `${req.baseUrl}${req.path}`;
    if (decoded.pwdReset && !['/api/auth/change-password', '/api/auth/me'].includes(path)) {
      return res.status(403).json({ error: 'Change your password to continue', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

/** Menu access gate. Administrator bypasses. */
function requireMenuAccess(...menuIds) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.role === 'Administrator') return next();

    const granted = (req.user.allowedMenus || []).some((m) => menuIds.includes(m));
    if (!granted) {
      return res.status(403).json({ error: 'You do not have access to this module' });
    }
    return next();
  };
}

/** Read gate: user must have the menu, writes additionally need canEdit. */
function requireEdit(menuId) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const roles = ROLE_CAN_EDIT[menuId] || ['Administrator'];
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Your role cannot modify this module' });
    }
    return next();
  };
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (req.user.role !== 'Administrator') {
    return res.status(403).json({ error: 'Administrator access required' });
  }
  return next();
}

module.exports = {
  authenticate, requireMenuAccess, requireEdit, requireAdmin,
  ROLE_DEFAULT_MENUS, ROLE_CAN_EDIT, resolveUserAllowedMenus
};
