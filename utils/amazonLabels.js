/**
 * Print-ready carton labels (4 x 6 in, one per carton) for an Amazon shipment that is ready
 * or later: ship from / to, POs, carton X of Y, ARN, contents with lot and expiry, and the
 * GS1-128 (00) SSCC barcode with its human-readable line.
 */
const { httpError } = require('./stock');
const { ssccBarcodeSvg } = require('./code128');
const { getShipment, getSettings } = require('./amazonShipments');

const LABEL_STATUSES = ['ready', 'asn_submitted', 'asn_accepted', 'asn_rejected'];
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);

const CSS = `
@page { size: 101.6mm 152.4mm; margin: 0; }
* { box-sizing: border-box; }
body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; }
.label { width: 101.6mm; height: 152.4mm; padding: 4mm; display: flex; flex-direction: column; gap: 2mm;
  page-break-after: always; break-after: page; overflow: hidden; }
.label:last-child { page-break-after: auto; break-after: auto; }
.row { display: flex; border: 0.4mm solid #000; }
.row > div { flex: 1; padding: 1.5mm 2mm; }
.row > div + div { border-left: 0.4mm solid #000; }
.k { font-size: 2.4mm; font-weight: bold; text-transform: uppercase; }
.v { font-size: 3.4mm; white-space: pre-line; }
.big { font-size: 9mm; font-weight: bold; line-height: 1.1; }
table { width: 100%; border-collapse: collapse; font-size: 2.9mm; }
th, td { border: 0.3mm solid #000; padding: 0.8mm 1mm; text-align: left; }
th { font-size: 2.3mm; text-transform: uppercase; }
.contents { flex: 1; overflow: hidden; }
.sscc { border: 0.4mm solid #000; padding: 2mm; text-align: center; }
.sscc svg { display: block; margin: 1mm auto; }
.hri { font-family: 'Courier New', monospace; font-size: 4mm; font-weight: bold; letter-spacing: 0.3mm; }
@media screen { body { background: #ddd; } .label { background: #fff; margin: 5mm auto; box-shadow: 0 0 2mm #888; } }
`;

function labelHtml(s, carton, n, total, shipFrom, poNumbers) {
  const rows = carton.items.map((l) => `
      <tr><td>${esc(l.vendor_sku || '—')}<br>${esc(l.asin || '')}</td><td>${esc(l.quantity)} ${esc(l.ordered_unit || '')}</td>
          <td>${esc(l.lot_number)}</td><td>${esc(l.expiry_date || '—')}</td></tr>`).join('');
  return `
  <section class="label">
    <div class="row">
      <div><div class="k">Ship from</div><div class="v">${esc(shipFrom || '—')}</div></div>
      <div><div class="k">Ship to (Amazon FC)</div><div class="big">${esc(s.ship_to_party_id)}</div></div>
    </div>
    <div class="row">
      <div><div class="k">PO</div><div class="v">${esc(poNumbers)}</div>${s.arn ? `<div class="k" style="margin-top:1mm">ARN</div><div class="v">${esc(s.arn)}</div>` : ''}</div>
      <div><div class="k">Carton</div><div class="big">${n} of ${total}</div></div>
    </div>
    <div class="contents">
      <table>
        <thead><tr><th>SKU / ASIN</th><th>Qty</th><th>Lot</th><th>Expiry</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="sscc">
      <div class="k">SSCC</div>
      ${ssccBarcodeSvg(carton.sscc)}
      <div class="hri">(00) ${esc(carton.sscc)}</div>
    </div>
  </section>`;
}

/** The whole printable page; throws 409 unless the shipment is ready (or later) and every carton has an SSCC. */
async function labelsHtml(db, id) {
  const s = await getShipment(db, id);
  if (!LABEL_STATUSES.includes(s.status)) {
    throw httpError(409, `Carton labels can be printed once the shipment is ready; it is ${s.status}`);
  }
  if (!s.cartons.length) throw httpError(409, 'This shipment has no cartons');
  if (s.cartons.some((c) => !c.sscc)) {
    throw httpError(409, 'Some cartons have no SSCC; move the shipment back to draft and mark it ready again');
  }
  const shipFrom = s.ship_from || (await getSettings(db)).ship_from;
  const poNumbers = s.pos.map((p) => p.po_number).join(', ');
  const labels = s.cartons.map((c, i) => labelHtml(s, c, i + 1, s.cartons.length, shipFrom, poNumbers)).join('');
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
