/**
 * Print-ready carton labels (4 x 6 in, one per carton) for an Amazon shipment that is ready
 * or later, laid out like Amazon's own carton labels: ship from / ship to (FC), the PO as a
 * Code 39 barcode, "Carton# X of Y" across the whole shipment, UPC and Qty, lot and expiry,
 * the tracking number when set, and the carton ID barcode: GS1-128 (00) SSCC, or Amazon's
 * AMZNCC code (Code 128) when the carton ID type is AMZNCC.
 */
const { httpError } = require('./stock');
const { ssccBarcodeSvg, amazonCartonIdSvg } = require('./code128');
const { code39Svg } = require('./code39');
const { getShipment, getSettings } = require('./amazonShipments');

const LABEL_STATUSES = ['ready', 'asn_submitted', 'asn_accepted', 'asn_rejected'];
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);
// Units (bags) in a carton line: cases x case size, or eaches.
const unitsOf = (l) => l.quantity * (l.ordered_unit === 'Cases' ? l.ordered_unit_size || 1 : 1);

const CSS = `
@page { size: 101.6mm 152.4mm; margin: 0; }
* { box-sizing: border-box; }
body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; }
.label { width: 101.6mm; height: 152.4mm; padding: 3mm; display: flex; flex-direction: column;
  page-break-after: always; break-after: page; overflow: hidden; }
.label:last-child { page-break-after: auto; break-after: auto; }
.row { display: flex; border: 0.4mm solid #000; border-bottom: 0; }
.row:last-child { border-bottom: 0.4mm solid #000; }
.row > div { flex: 1; padding: 1.2mm 2mm; min-width: 0; }
.row > div + div { border-left: 0.4mm solid #000; }
.k { font-size: 2.3mm; font-weight: bold; text-transform: uppercase; }
.v { font-size: 3.2mm; white-space: pre-line; }
.big { font-size: 8mm; font-weight: bold; line-height: 1.1; }
.mid { font-size: 5mm; font-weight: bold; }
.po svg { display: block; margin: 0.5mm 0; max-width: 100%; }
table { width: 100%; border-collapse: collapse; font-size: 2.8mm; }
th, td { border-bottom: 0.2mm solid #000; padding: 0.5mm 0.8mm; text-align: left; }
th { font-size: 2.2mm; text-transform: uppercase; }
.grow { flex: 1; overflow: hidden; }
.id { text-align: center; }
.id svg { display: block; margin: 1mm auto; max-width: 100%; }
.hri { font-family: 'Courier New', monospace; font-size: 3.8mm; font-weight: bold; letter-spacing: 0.3mm; }
@media screen { body { background: #ddd; } .label { background: #fff; margin: 5mm auto; box-shadow: 0 0 2mm #888; } }
`;

function poBarcode(poNumber) {
  try {
    return code39Svg(poNumber);
  } catch {
    return ''; // a PO number Code 39 cannot carry: printed as text only
  }
}

function cartonIdBlock(carton, idType) {
  if (idType === 'AMZNCC') {
    if (!carton.amazon_carton_id) return '<div class="k">Amazon carton ID</div><div class="v">Not entered: use Amazon\'s label</div>';
    return `<div class="k">Amazon carton ID</div>${amazonCartonIdSvg(carton.amazon_carton_id)}<div class="hri">${esc(carton.amazon_carton_id)}</div>`;
  }
  return `<div class="k">SSCC</div>${ssccBarcodeSvg(carton.sscc)}<div class="hri">(00) ${esc(carton.sscc)}</div>`;
}

function labelHtml(s, carton, n, total, shipFrom, idType) {
  const poNumbers = [...new Set(carton.items.map((l) => l.po_number))];
  const upcs = [...new Set(carton.items.map((l) => l.upc || l.vendor_sku || '—'))];
  const codeTitle = carton.items.every((l) => l.upc) ? 'UPC' : 'UPC / SKU';
  const qty = carton.items.reduce((a, l) => a + unitsOf(l), 0);
  const rows = carton.items.map((l) => `
        <tr><td>${esc(l.vendor_sku || '—')} ${esc(l.asin || '')}</td><td>${esc(unitsOf(l))}</td>
            <td>${esc(l.lot_number)}</td><td>${esc(l.expiry_date || '—')}</td></tr>`).join('');
  return `
  <section class="label">
    <div class="row">
      <div><div class="k">Ship from</div><div class="v">${esc(shipFrom || '—')}</div></div>
      <div><div class="k">Ship to</div><div class="v">Amazon.ca</div><div class="big">${esc(s.ship_to_party_id)}</div></div>
    </div>
    <div class="row">
      <div class="po"><div class="k">PO</div>${poNumbers.map((p) => `${poBarcode(p)}<div class="mid">${esc(p)}</div>`).join('')}
        ${s.arn ? `<div class="k">ARN ${esc(s.arn)}</div>` : ''}</div>
    </div>
    <div class="row">
      <div><div class="k">${codeTitle}</div><div class="mid">${upcs.map(esc).join('<br>')}</div></div>
      <div style="flex:0 0 24mm"><div class="k">Qty</div><div class="big">${qty}</div></div>
      <div style="flex:0 0 30mm"><div class="k">Carton#</div><div class="mid">${n} of ${total}</div></div>
    </div>
    <div class="row grow">
      <div><table>
        <thead><tr><th>SKU / ASIN</th><th>Qty</th><th>Lot</th><th>Expiry</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>
    </div>
    ${carton.tracking_number ? `<div class="row"><div><div class="k">Tracking #</div><div class="mid">${esc(carton.tracking_number)}</div></div></div>` : ''}
    <div class="row"><div class="id">${cartonIdBlock(carton, idType)}</div></div>
  </section>`;
}

/** The whole printable page; throws 409 unless the shipment is ready (or later) and, with SSCC IDs, every carton has one. */
async function labelsHtml(db, id) {
  const s = await getShipment(db, id);
  if (!LABEL_STATUSES.includes(s.status)) {
    throw httpError(409, `Carton labels can be printed once the shipment is ready; it is ${s.status}`);
  }
  if (!s.cartons.length) throw httpError(409, 'This shipment has no cartons');
  const settings = await getSettings(db);
  const idType = settings.amazon_carton_id_type;
  if (idType === 'SSCC' && s.cartons.some((c) => !c.sscc)) {
    throw httpError(409, 'Some cartons have no SSCC; move the shipment back to draft and mark it ready again');
  }
  const shipFrom = s.ship_from || settings.ship_from;
  const poNumbers = s.pos.map((p) => p.po_number).join(', ');
  const labels = s.cartons.map((c, i) => labelHtml(s, c, i + 1, s.cartons.length, shipFrom, idType)).join('');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Carton labels · ${esc(s.ship_to_party_id)} · ${esc(poNumbers)}</title>
<style>${CSS}</style>
</head>
<body>${labels}
</body>
</html>`;
}

module.exports = { labelsHtml, esc };
