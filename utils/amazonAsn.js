/**
 * Amazon ASN: one shipmentConfirmation per Amazon shipment, built from the official SP-API
 * model (vendor-shipments-api-model/vendorShipments.json, SubmitShipmentConfirmationsRequest),
 * and its status from the Vendor Transaction Status API (getTransaction).
 *
 * State flow: ready --submit--> asn_submitted --check--> asn_accepted | asn_rejected (Processing: unchanged).
 * asn_rejected --reopen--> ready (stock stays shipped; header and carton weights/dimensions can be fixed)
 * --submit--> asn_submitted again, as shipmentConfirmationType "Replace" with the same shipmentIdentifier.
 */
const amazonClient = require('./amazonClient');
const { httpError } = require('./stock');
const { isValidSscc } = require('./sscc');
const { getShipment, getSettings, loadShipment, requireStatus } = require('./amazonShipments');

const SUBMIT_PATH = '/vendor/shipping/v1/shipmentConfirmations';
const TRANSACTION_PATH = '/vendor/transactions/v1/transactions/';

const seq3 = (n) => String(n).padStart(3, '0');                 // "001": the model's numbering for items and cartons
const decimal = (v) => String(Number(Number(v).toFixed(6)));     // the model's Decimal is a string
const cmToMeter = (cm) => decimal(Number(cm) / 100);             // Dimensions allow In|Ft|Meter|Yard, not cm
const dateTime = (day) => `${day}T00:00:00Z`;
const noon = (day) => `${day}T12:00:00Z`;
const shipmentIdentifier = (s) => `NM-${s.id.slice(0, 8).toUpperCase()}`;
const todayUtc = () => new Date().toISOString().slice(0, 10);

/** shippedDate must not be in the future: noon UTC on the pickup day, or now when that is still ahead. */
const shippedDateOf = (day, now) => new Date(Math.min(Date.parse(`${day}T12:00:00Z`), now.getTime())).toISOString();

/**
 * The carrier's shipment reference (PRO), mandatory for US/CA/MX. For a small parcel shipment
 * it is the first carton's tracking number (UPS: the lead package of the shipment).
 */
const proNumberOf = (s) => s.cartons[0]?.tracking_number || null;
const isSmallParcel = (s) => s.mode !== 'LTL';

function sellingPartyOf(s, settings) {
  if (settings.amazon_selling_party_id) return settings.amazon_selling_party_id;
  const fromPos = [...new Set(s.pos.map((p) => p.selling_party_id).filter(Boolean))];
  return fromPos.length === 1 ? fromPos[0] : null;
}

/**
 * The submitShipmentConfirmations body for one shipment (getShipment output) and the Amazon settings.
 * Fields that are not known are left out rather than sent empty.
 */
function buildShipmentConfirmation(s, settings, now = new Date()) {
  const idType = settings.amazon_carton_id_type || 'SSCC';
  const cartonId = (c) => (idType === 'AMZNCC' ? c.amazon_carton_id : c.sscc);
  const pro = proNumberOf(s);
  const itemsById = new Map(s.items.map((i) => [i.id, i]));
  const shipped = s.items.filter((i) => i.planned > 0);
  const refOf = new Map(shipped.map((i, n) => [i.id, seq3(n + 1)]));
  const quantity = (item, amount) => ({
    amount,
    unitOfMeasure: item.ordered_unit,
    unitSize: item.ordered_unit_size ?? 1
  });
  // Standard case = one product per carton; otherwise the cartons are assortments.
  const singleProduct = s.cartons.every((c) => new Set(c.items.map((l) => itemsById.get(l.po_item_id)?.asin || l.po_item_id)).size === 1);

  const confirmation = {
    shipmentIdentifier: shipmentIdentifier(s),
    shipmentConfirmationType: s.asn_transaction_id ? 'Replace' : 'Original',
    shipmentType: isSmallParcel(s) ? 'SmallParcel' : 'LessThanTruckLoad',
    shipmentStructure: singleProduct ? 'LooseStandardCase' : 'LooseAssortmentCase',
    ...(s.arn ? { amazonReferenceNumber: s.arn } : {}),
    shipmentConfirmationDate: now.toISOString(),
    ...(s.requested_pickup_date ? { shippedDate: shippedDateOf(s.requested_pickup_date, now) } : {}),
    ...(s.estimated_delivery_date ? { estimatedDeliveryDate: noon(s.estimated_delivery_date) } : {}),
    transportationDetails: {
      carrierScac: s.carrier_scac || 'UPSN',
      ...(pro ? { carrierShipmentReferenceNumber: pro } : {}),
      transportationMode: 'Road',
      // Shipment reference ID / BOL in Vendor Central = the QuickBooks invoice number.
      ...(s.invoice_number ? { billOfLadingNumber: s.invoice_number } : {})
    },
    sellingParty: { partyId: sellingPartyOf(s, settings) || '' },
    shipFromParty: { partyId: settings.amazon_ship_from_party_id || '' },
    shipToParty: { partyId: s.ship_to_party_id },
    shipmentMeasurements: {
      ...(s.estimated_weight_lbs != null ? { grossShipmentWeight: { unitOfMeasure: 'Lb', value: decimal(s.estimated_weight_lbs) } } : {}),
      cartonCount: s.cartons.length // not palletized
    },
    shippedItems: shipped.map((i) => ({
      itemSequenceNumber: refOf.get(i.id),
      ...(i.asin ? { amazonProductIdentifier: i.asin } : {}),
      ...(i.vendor_sku ? { vendorProductIdentifier: i.vendor_sku } : {}),
      shippedQuantity: quantity(i, i.planned),
      itemDetails: { purchaseOrderNumber: i.po_number }
    })),
    cartons: s.cartons.map((c) => ({
      ...(cartonId(c) ? { cartonIdentifiers: [{ containerIdentificationType: idType, containerIdentificationNumber: cartonId(c) }] } : {}),
      cartonSequenceNumber: seq3(c.carton_number),
      ...(c.tracking_number ? { trackingNumber: c.tracking_number } : {}),
      ...(c.length_cm != null && c.width_cm != null && c.height_cm != null ? {
        dimensions: { length: cmToMeter(c.length_cm), width: cmToMeter(c.width_cm), height: cmToMeter(c.height_cm), unitOfMeasure: 'Meter' }
      } : {}),
      ...(c.weight_kg != null ? { weight: { unitOfMeasure: 'Kg', value: decimal(c.weight_kg) } } : {}),
      items: c.items.map((l) => ({
        itemReference: refOf.get(l.po_item_id),
        shippedQuantity: quantity(itemsById.get(l.po_item_id), l.quantity),
        itemDetails: {
          purchaseOrderNumber: l.po_number,
          ...(l.lot_number ? { lotNumber: l.lot_number } : {}),
          ...(l.expiry_date ? { expiry: { expiryDate: dateTime(l.expiry_date) } } : {})
        }
      }))
    }))
  };
  return { shipmentConfirmations: [confirmation] };
}

/** Human-readable reasons the ASN cannot be sent; empty when it can. */
function validateAsn(s, settings) {
  const problems = [];
  if (!settings.amazon_ship_from_party_id) problems.push('Set the Amazon ship-from party ID (your warehouse ID at Amazon) in Amazon settings');
  if (!sellingPartyOf(s, settings)) {
    problems.push('Set the Amazon selling party ID (vendor code) in Amazon settings: the POs do not show a single one');
  }
  if (!s.requested_pickup_date) problems.push('Set the pickup date: Amazon needs the shipped date');
  else if (s.requested_pickup_date > todayUtc()) {
    problems.push(`The pickup date ${s.requested_pickup_date} is in the future: send the ASN once the shipment has left`);
  }
  if (s.estimated_delivery_date && s.requested_pickup_date && s.estimated_delivery_date < s.requested_pickup_date) {
    problems.push(`The estimated delivery date ${s.estimated_delivery_date} is before the pickup date ${s.requested_pickup_date}`);
  }
  if (!s.cartons.length) problems.push('The shipment has no cartons');
  // Mandatory for US, CA and MX shipment confirmations (model: TransportationDetailsForShipmentConfirmation).
  if (!s.carrier_scac) problems.push('Set the carrier SCAC (UPS: UPSN)');
  if (s.cartons.length && !proNumberOf(s)) {
    problems.push('Amazon needs the carrier reference (PRO) number: enter the tracking number of carton 1');
  }
  if (!isSmallParcel(s) && !s.invoice_number) problems.push('LTL shipments need a BOL number: set the shipment reference (invoice #)');
  const amzncc = settings.amazon_carton_id_type === 'AMZNCC';
  for (const c of s.cartons) {
    if (amzncc) {
      if (!c.amazon_carton_id) problems.push(`Carton ${c.carton_number} has no Amazon carton ID (AMZNCC): type or import it from Amazon's labels`);
    } else if (!c.sscc) problems.push(`Carton ${c.carton_number} has no SSCC: mark the shipment ready to assign one`);
    else if (!isValidSscc(c.sscc)) problems.push(`Carton ${c.carton_number} has an invalid SSCC (${c.sscc})`);
    if (isSmallParcel(s) && !c.tracking_number) problems.push(`Carton ${c.carton_number} has no tracking number: small parcel ASNs need one per carton`);
    for (const l of c.items) {
      const what = `Carton ${c.carton_number}, PO ${l.po_number} item ${l.item_seq}`;
      if (!l.lot_number) problems.push(`${what} has no lot number`);
      if (!l.expiry_date) problems.push(`${what} has no expiry date`);
    }
  }
  for (const i of s.items) {
    if (i.planned > 0 && !['Cases', 'Eaches'].includes(i.ordered_unit)) {
      problems.push(`PO ${i.po_number} item ${i.item_seq} has no unit of measure (Cases or Eaches); sync the PO again`);
    }
    if (i.remaining < 0) {
      problems.push(`PO ${i.po_number} item ${i.item_seq}: ${i.planned} shipped but only ${i.limit - i.in_other_shipments} left on the PO`);
    }
  }
  return problems;
}

/** What would be sent now, and what blocks it (no network). */
async function previewAsn(db, id) {
  const s = await getShipment(db, id);
  const settings = await getSettings(db);
  return { body: buildShipmentConfirmation(s, settings), problems: validateAsn(s, settings) };
}

/** ready -> asn_submitted. The row lock makes a second, parallel submit wait and then fail on the status. */
async function submitAsn(client, id) {
  const locked = await loadShipment(client, id, { lock: true });
  requireStatus(locked, ['ready'], 'submit the ASN');
  const s = await getShipment(client, id);
  const settings = await getSettings(client);
  const problems = validateAsn(s, settings);
  if (problems.length) {
    const err = httpError(409, `ASN not sent: ${problems.join('; ')}`);
    err.details = { problems };
    throw err;
  }
  const body = buildShipmentConfirmation(s, settings);
  const res = await amazonClient.request('POST', SUBMIT_PATH, { body });
  const transactionId = res?.payload?.transactionId;
  if (!transactionId) throw httpError(502, 'Amazon accepted the ASN request but returned no transaction ID');
  await client.query(
    `UPDATE amazon_shipments SET status = 'asn_submitted', asn_transaction_id = $2, asn_payload = $3,
            asn_status_message = NULL, asn_submitted_at = NOW(), updated_at = NOW() WHERE id = $1`,
    [id, transactionId, JSON.stringify(body)]
  );
  return { transactionId, type: body.shipmentConfirmations[0].shipmentConfirmationType };
}

const errorText = (errors) => (errors || []).map((e) => `${e.code}: ${e.message}${e.details ? ` (${e.details})` : ''}`).join('\n');

/** asn_submitted -> asn_accepted (Success) | asn_rejected (Failure); Processing leaves it as it is. */
async function checkAsnStatus(client, id) {
  const s = await loadShipment(client, id, { lock: true });
  requireStatus(s, ['asn_submitted'], 'check the ASN');
  const res = await amazonClient.request('GET', `${TRANSACTION_PATH}${encodeURIComponent(s.asn_transaction_id)}`);
  const tx = res?.payload?.transactionStatus;
  if (!tx?.status) throw httpError(502, 'Amazon returned no transaction status');
  if (tx.status === 'Success') {
    await client.query("UPDATE amazon_shipments SET status = 'asn_accepted', asn_status_message = NULL, updated_at = NOW() WHERE id = $1", [id]);
  } else if (tx.status === 'Failure') {
    await client.query(
      "UPDATE amazon_shipments SET status = 'asn_rejected', asn_status_message = $2, updated_at = NOW() WHERE id = $1",
      [id, errorText(tx.errors) || 'Amazon rejected the ASN without an error message']
    );
  }
  return { transactionStatus: tx.status };
}

module.exports = { buildShipmentConfirmation, validateAsn, previewAsn, submitAsn, checkAsnStatus, shipmentIdentifier };
