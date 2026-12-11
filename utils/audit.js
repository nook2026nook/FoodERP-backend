const logger = require('../logger');

// States go in as JSON text: pg would send a JS array as a Postgres array, which jsonb rejects.
const json = (v) => (v == null ? null : JSON.stringify(v));

async function logAudit(db, userId, action, entity, entityId, beforeState, afterState, ip = null) {
  // A transaction client (withTransaction) has release(); a failed insert there would abort the
  // whole transaction and COMMIT would silently roll it back, so isolate it in a savepoint.
  const inTransaction = typeof db.release === 'function';
  try {
    if (inTransaction) await db.query('SAVEPOINT audit_log_write');
    await db.query(
      `INSERT INTO audit_log (user_id, action, entity, entity_id, before_state, after_state, ip_address)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [userId || null, action, entity, entityId != null ? String(entityId) : null,
       json(beforeState), json(afterState), ip || null]
    );
    if (inTransaction) await db.query('RELEASE SAVEPOINT audit_log_write');
  } catch (err) {
    // Never block a business operation because auditing failed.
    if (inTransaction) await db.query('ROLLBACK TO SAVEPOINT audit_log_write').catch(() => {});
    logger.error({ err, action, entity }, 'audit log write failed');
  }
}

module.exports = { logAudit };
