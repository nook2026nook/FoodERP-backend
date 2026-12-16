/**
 * Pull Amazon Vendor Central purchase orders (SP-API getPurchaseOrders) into
 * amazon_purchase_orders / amazon_po_items.
 * - Window: changedAfter (default: start of the last successful sync, else 30 days ago) to now,
 *   split into 7-day slices because the API refuses longer date ranges.
 * - Each PO and its items are upserted in one transaction (item ids stay stable);
 *   items Amazon stopped sending are deleted unless a carton already holds them.
 * - Items map to recipe + format + bag/box through amazon_item_map (by vendor SKU);
 *   unmapped SKUs are reported, never guessed.
 */
const { withTransaction } = require('../db');
const amazonClient = require('./amazonClient');

const PATH = '/vendor/orders/v1/purchaseOrders';
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_MS = 7 * DAY_MS;
const DEFAULT_LOOKBACK_MS = 30 * DAY_MS;

/** "2027-01-22T08:00:00Z--2027-01-28T08:00:00Z" -> [start, end] (DateTimeInterval). */
function parseWindow(value) {
  const [start, end] = typeof value === 'string' ? value.split('--') : [];
  return [start || null, end || null];
}

async function lastSuccessfulStart(db) {
  const { rows } = await db.query(
    "SELECT started_at FROM amazon_sync_log WHERE kind = 'purchase_orders' AND ok ORDER BY started_at DESC LIMIT 1"
  );
  return rows[0]?.started_at || null;
}

async function saveOrder(order, unmapped) {
  const d = order.orderDetails || {};
  const items = d.items || [];
  const [shipStart, shipEnd] = parseWindow(d.shipWindow);
  return withTransaction(async (client) => {
    const { rows: [po] } = await client.query(
      `INSERT INTO amazon_purchase_orders (po_number, po_state, po_date, ship_window_start, ship_window_end,
         ship_to_party_id, selling_party_id, freight_terms, payment_terms, raw, last_changed_at, synced_at, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),'api')
       ON CONFLICT (po_number) DO UPDATE SET
         po_state = EXCLUDED.po_state, po_date = EXCLUDED.po_date,
         ship_window_start = EXCLUDED.ship_window_start, ship_window_end = EXCLUDED.ship_window_end,
         ship_to_party_id = EXCLUDED.ship_to_party_id, selling_party_id = EXCLUDED.selling_party_id,
         freight_terms = EXCLUDED.freight_terms, payment_terms = EXCLUDED.payment_terms, raw = EXCLUDED.raw,
         last_changed_at = EXCLUDED.last_changed_at, synced_at = NOW(), source = 'api', updated_at = NOW()
       RETURNING id`,
      [order.purchaseOrderNumber, order.purchaseOrderState, d.purchaseOrderDate || null, shipStart, shipEnd,
        d.shipToParty?.partyId || null, d.sellingParty?.partyId || null,
        d.importDetails?.methodOfPayment || null, d.paymentMethod || null, order,
        d.purchaseOrderChangedDate || d.purchaseOrderStateChangedDate || null]
    );

    const skus = [...new Set(items.map((i) => i.vendorProductIdentifier).filter(Boolean))];
    const { rows: maps } = await client.query(
      'SELECT vendor_sku, recipe_id, format, unit_type FROM amazon_item_map WHERE vendor_sku = ANY($1)', [skus]
    );
    const mapBySku = new Map(maps.map((m) => [m.vendor_sku, m]));

    // Lines imported from the Vendor Central file use the SKU as item_seq: re-key them so they are
    // updated, not duplicated (cartons point at the row id, which stays).
    for (const item of items) {
      if (!item.vendorProductIdentifier) continue;
      await client.query(
        `UPDATE amazon_po_items SET item_seq = $3 WHERE po_id = $1 AND vendor_sku = $2 AND item_seq = $2
            AND NOT EXISTS (SELECT 1 FROM amazon_po_items x WHERE x.po_id = $1 AND x.item_seq = $3)`,
        [po.id, item.vendorProductIdentifier, String(item.itemSequenceNumber)]);
    }

    // Items Amazon no longer sends go, unless a carton already holds them (the FK keeps those).
    await client.query(
      `DELETE FROM amazon_po_items i WHERE i.po_id = $1 AND NOT (i.item_seq = ANY($2::text[]))
          AND NOT EXISTS (SELECT 1 FROM amazon_carton_items c WHERE c.po_item_id = i.id)`,
      [po.id, items.map((i) => String(i.itemSequenceNumber))]
    );
    for (const item of items) {
      const sku = item.vendorProductIdentifier || null;
      const map = sku ? mapBySku.get(sku) : null;
      if (!map) unmapped.add(sku || `ASIN ${item.amazonProductIdentifier}`);
      // Upsert keeps amazon_po_items.id stable, so cartons can reference it.
      await client.query(
        `INSERT INTO amazon_po_items (po_id, item_seq, asin, vendor_sku, ordered_qty, ordered_unit, ordered_unit_size,
           net_cost, currency, recipe_id, format, unit_type, raw)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (po_id, item_seq) DO UPDATE SET
           asin = EXCLUDED.asin, vendor_sku = EXCLUDED.vendor_sku, ordered_qty = EXCLUDED.ordered_qty,
           ordered_unit = EXCLUDED.ordered_unit, ordered_unit_size = EXCLUDED.ordered_unit_size,
           net_cost = EXCLUDED.net_cost, currency = EXCLUDED.currency, recipe_id = EXCLUDED.recipe_id,
           format = EXCLUDED.format, unit_type = EXCLUDED.unit_type, raw = EXCLUDED.raw`,
        [po.id, item.itemSequenceNumber, item.amazonProductIdentifier || null, sku,
          item.orderedQuantity?.amount ?? null, item.orderedQuantity?.unitOfMeasure || null,
          item.orderedQuantity?.unitSize ?? null,
          item.netCost?.amount ?? null, item.netCost?.currencyCode || null,
          map?.recipe_id || null, map?.format || null, map?.unit_type || null, item]
      );
    }
    return items.length;
  });
}

/**
 * Sync purchase orders changed after `changedAfter`. Returns { pos, items, unmapped_skus }.
 * `client` is replaceable in tests; the default is the real SP-API client.
 */
async function syncPurchaseOrders(db, { changedAfter, client = amazonClient } = {}) {
  const { rows: [log] } = await db.query(
    "INSERT INTO amazon_sync_log (kind) VALUES ('purchase_orders') RETURNING id, started_at"
  );
  const until = new Date(log.started_at);
  const since = new Date(changedAfter || (await lastSuccessfulStart(db)) || until - DEFAULT_LOOKBACK_MS);
  const itemsByPo = new Map(); // a PO seen in two windows is counted once, with its latest items
  const unmapped = new Set();

  try {
    for (let from = since; from < until; from = new Date(from.getTime() + WINDOW_MS)) {
      const to = new Date(Math.min(from.getTime() + WINDOW_MS, until.getTime()));
      let nextToken;
      do {
        const body = await client.request('GET', PATH, {
          query: {
            limit: 100, includeDetails: true,
            changedAfter: from.toISOString(), changedBefore: to.toISOString(), nextToken
          }
        });
        for (const order of body?.payload?.orders || []) {
          itemsByPo.set(order.purchaseOrderNumber, await saveOrder(order, unmapped));
        }
        nextToken = body?.payload?.pagination?.nextToken;
      } while (nextToken);
    }
  } catch (e) {
    await db.query('UPDATE amazon_sync_log SET finished_at = NOW(), ok = false, error = $2 WHERE id = $1',
      [log.id, e.message]);
    throw e;
  }

  const items = [...itemsByPo.values()].reduce((a, b) => a + b, 0);
  const counts = { pos: itemsByPo.size, items, unmapped_skus: [...unmapped].sort() };
  await db.query('UPDATE amazon_sync_log SET finished_at = NOW(), ok = true, counts = $2 WHERE id = $1',
    [log.id, counts]);
  return counts;
}

module.exports = { syncPurchaseOrders, parseWindow };
