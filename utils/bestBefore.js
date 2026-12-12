/**
 * Best before date (BBD), the client's rule: the 27th of the production month, one year later.
 * Always the 27th, the same for every product. Production 2026-12-xx -> 2027-12-27.
 * (Migration 016 backfilled existing batches with the same rule in SQL.)
 */
function bestBeforeFor(productionDate) {
  const m = /^(\d{4})-(\d{2})-\d{2}/.exec(String(productionDate ?? ''));
  if (!m) throw new Error('A production date (YYYY-MM-DD) is needed for the best before date');
  return `${Number(m[1]) + 1}-${m[2]}-27`;
}

/**
 * Set a batch's BBD after its production date was written.
 * override: undefined = keep a typed date, otherwise follow the rule; null = back to the rule;
 * 'YYYY-MM-DD' = typed by the user (kept when the production date changes later).
 */
async function applyBestBefore(client, batchId, override) {
  const { rows: [b] } = await client.query(
    'SELECT production_date, best_before_date, best_before_manual FROM production_batches WHERE id = $1', [batchId]
  );
  const manual = override === undefined ? b.best_before_manual && Boolean(b.best_before_date) : override !== null;
  const date = override || (manual ? b.best_before_date : bestBeforeFor(b.production_date));
  await client.query(
    'UPDATE production_batches SET best_before_date = $2, best_before_manual = $3 WHERE id = $1', [batchId, date, manual]
  );
}

module.exports = { bestBeforeFor, applyBestBefore };
