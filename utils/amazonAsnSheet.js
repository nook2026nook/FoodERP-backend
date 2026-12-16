/**
 * Amazon file mode, part 3: fill Amazon's own ASN spreadsheet (Vendor Central > Shipments > ARN > Submit ASN >
 * Use spreadsheet) from a packed ERP shipment, so it can be uploaded back without the SP-API.
 *
 * The workbook has shapes, comments, defined names, data validations and sheet protection that spreadsheet
 * libraries drop, so it is NOT loaded and re-saved: the zip is opened, only the needed <c> elements of the two
 * sheets (and sharedStrings) are patched, and every other part is copied byte for byte. No dependency: the zip
 * container is read and written here with node's zlib.
 */
const zlib = require('zlib');
const { httpError } = require('./stock');

// ---------- zip container (store / deflate only, no zip64) ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Entries in archive order: { name, method, central (bytes), offset, end } (offset..end = local header + data + descriptor). */
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw httpError(400, 'This is not an Excel (.xlsx) file');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (cdOffset === 0xFFFFFFFF || count === 0xFFFF) throw httpError(400, 'Zip64 files are not supported');
  const entries = [];
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw httpError(400, 'This is not a valid Excel (.xlsx) file');
    const nameLen = buf.readUInt16LE(p + 28); const extraLen = buf.readUInt16LE(p + 30); const commentLen = buf.readUInt16LE(p + 32);
    const len = 46 + nameLen + extraLen + commentLen;
    entries.push({
      name: buf.toString('utf8', p + 46, p + 46 + nameLen), method: buf.readUInt16LE(p + 10),
      central: Buffer.from(buf.subarray(p, p + len)), offset: buf.readUInt32LE(p + 42)
    });
    p += len;
  }
  const byOffset = [...entries].sort((a, b) => a.offset - b.offset);
  byOffset.forEach((e, i) => { e.end = i + 1 < byOffset.length ? byOffset[i + 1].offset : cdOffset; });
  return { buf, entries };
}

function entryData(zip, name) {
  const e = zip.entries.find((x) => x.name === name);
  if (!e) return null;
  const { buf } = zip;
  const csize = e.central.readUInt32LE(20);
  const start = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
  const raw = buf.subarray(start, start + csize);
  if (e.method === 0) return Buffer.from(raw);
  if (e.method === 8) {
    // Capped: a few hundred KB can otherwise inflate to more memory than the server has.
    try { return zlib.inflateRawSync(raw, { maxOutputLength: 30 * 1024 * 1024 }); }
    catch { throw httpError(400, `${name} is damaged or too large`); }
  }
  throw httpError(400, `Unsupported zip compression in ${name}`);
}

/** A new zip: entries in `changes` (name -> Buffer) are re-written, all others are copied byte for byte. */
function writeZip(zip, changes) {
  const parts = []; const central = []; let pos = 0;
  for (const e of zip.entries) {
    let local; let c;
    const nameBuf = Buffer.from(e.name, 'utf8');
    if (changes[e.name]) {
      const data = changes[e.name];
      const packed = zlib.deflateRawSync(data);
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0, 6); h.writeUInt16LE(8, 8);
      h.writeUInt16LE(e.central.readUInt16LE(12), 10); h.writeUInt16LE(e.central.readUInt16LE(14), 12);  // time, date
      h.writeUInt32LE(crc32(data), 14); h.writeUInt32LE(packed.length, 18); h.writeUInt32LE(data.length, 22);
      h.writeUInt16LE(nameBuf.length, 26); h.writeUInt16LE(0, 28);
      local = Buffer.concat([h, nameBuf, packed]);
      c = Buffer.from(e.central);
      c.writeUInt16LE(20, 6); c.writeUInt16LE(0, 8); c.writeUInt16LE(8, 10);   // version needed, flags (no descriptor), deflate
      c.writeUInt32LE(crc32(data), 16); c.writeUInt32LE(packed.length, 20); c.writeUInt32LE(data.length, 24);
    } else {
      local = zip.buf.subarray(e.offset, e.end);
      c = Buffer.from(e.central);
    }
    c.writeUInt32LE(pos, 42);
    parts.push(local); central.push(c); pos += local.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(zip.entries.length, 8); end.writeUInt16LE(zip.entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(pos, 16);
  return Buffer.concat([...parts, cd, end]);
}

// ---------- worksheet cells ----------

const XML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => XML_ESC[c]);
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
const textOf = (xml) => unesc([...xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(''));

const colNum = (letters) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const colName = (n) => { let s = ''; for (; n > 0; n = Math.floor((n - 1) / 26)) s = LETTERS[(n - 1) % 26] + s; return s; };
const CELL = /<c r="([A-Z]+)(\d+)"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

function sharedStringsOf(xml) {
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)].map((m) => (m[1] ? textOf(m[1]) : ''));
}

/** Cells of a sheet: Map "J5" -> { col, row, text, num, formula } (text/num are the shown value). */
function readCells(xml, strings) {
  const cells = new Map();
  for (const m of xml.matchAll(CELL)) {
    const [, col, row, attrs, body = ''] = m;
    const t = /\bt="(\w+)"/.exec(attrs)?.[1];
    const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
    let text = '';
    if (t === 's' && v !== undefined) text = strings[Number(v)] ?? '';
    else if (t === 'inlineStr') text = textOf(body);
    else if (v !== undefined) text = unesc(v);
    const num = t === 'n' || t === undefined ? (v !== undefined && v !== '' ? Number(v) : null) : null;
    cells.set(col + row, { col: colNum(col), row: Number(row), text: text.trim(), num: Number.isFinite(num) ? num : null, formula: /<f[\s>]/.test(body), t });
  }
  return cells;
}

/** Shared strings being edited: new text is appended, count / uniqueCount kept right. */
class StringTable {
  constructor(xml) { this.xml = xml; this.added = []; this.delta = 0; this.total = sharedStringsOf(xml).length; }
  add(text) {
    this.added.push(`<si><t xml:space="preserve">${esc(text)}</t></si>`);
    return this.total + this.added.length - 1;
  }
  toString() {
    let xml = this.xml.replace('</sst>', `${this.added.join('')}</sst>`);
    xml = xml.replace(/(<sst\b[^>]*?\scount=")(\d+)"/, (_, a, n) => `${a}${Number(n) + this.delta}"`);
    return xml.replace(/(<sst\b[^>]*?\suniqueCount=")(\d+)"/, (_, a, n) => `${a}${Number(n) + this.added.length}"`);
  }
}

/** Patch one existing <c>, keeping its style (s=). value: number | string | null (blank). Formulas are never touched. */
function setCell(sheetXml, ref, value, strings) {
  const re = new RegExp(`<c r="${ref}"([^>]*?)(?:/>|>([\\s\\S]*?)</c>)`);
  const m = re.exec(sheetXml);
  if (!m) throw httpError(400, `The spreadsheet has no cell ${ref}: this does not look like Amazon's current ASN template`);
  const [whole, attrs, body = ''] = m;
  if (/<f[\s>]/.test(body)) throw httpError(400, `Cell ${ref} holds a formula; it is not written`);
  const s = /\bs="(\d+)"/.exec(attrs)?.[1];
  const style = s ? ` s="${s}"` : '';
  if (/\bt="s"/.test(attrs)) strings.delta -= 1;
  let next;
  if (value === null || value === '') next = `<c r="${ref}"${style}/>`;
  else if (typeof value === 'number') next = `<c r="${ref}"${style} t="n"><v>${value}</v></c>`;
  else { strings.delta += 1; next = `<c r="${ref}"${style} t="s"><v>${strings.add(value)}</v></c>`; }
  return sheetXml.replace(whole, () => next);
}

// ---------- reading the template ----------

const bad = (msg) => httpError(400, msg);
const norm = (s) => String(s || '').trim().toLowerCase();

function sheetPath(zip, name) {
  const wb = entryData(zip, 'xl/workbook.xml')?.toString('utf8');
  const rels = entryData(zip, 'xl/_rels/workbook.xml.rels')?.toString('utf8');
  if (!wb || !rels) throw bad('This is not an Excel workbook');
  const sheet = [...wb.matchAll(/<sheet\b[^>]*>/g)].map((m) => m[0]).find((t) => unesc(/\bname="([^"]*)"/.exec(t)?.[1] || '') === name);
  const rid = sheet && /\br:id="([^"]*)"/.exec(sheet)?.[1];
  const rel = rid && [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((t) => new RegExp(`\\bId="${rid}"`).test(t));
  const target = rel && /\bTarget="([^"]*)"/.exec(rel)?.[1];
  return target ? `xl/${target.replace(/^\/?(xl\/)?/, '')}` : null;
}

const INFO_LABELS = {
  date: /^shipment date/i, carrier: /^carrier:?$/i, ref: /^shipper.?s reference/i, tracking: /^carrier.?s reference/i,
  cartons: /^total cartons/i, pallets: /^number of pallets/i, weight: /^total shipment weight/i, volume: /^total shipment volume/i
};

/**
 * Reads Amazon's ASN template. Cells are found by their labels and headers, never by a fixed box count.
 * Returns { asn_number, boxes, rows, info, refs } where refs are the cell addresses fill() writes to.
 */
function readTemplate(buffer) {
  const zip = readZip(buffer);
  const reqPath = sheetPath(zip, 'ASN Request');
  if (!reqPath) throw bad('This is not the Amazon ASN spreadsheet: it has no "ASN Request" sheet');
  const infoPath = sheetPath(zip, 'ASN Info');
  if (!infoPath) throw bad('This is not the Amazon ASN spreadsheet: it has no "ASN Info" sheet');
  const sst = entryData(zip, 'xl/sharedStrings.xml')?.toString('utf8');
  const reqXml = entryData(zip, reqPath)?.toString('utf8');
  const infoXml = entryData(zip, infoPath)?.toString('utf8');
  if (!sst || !reqXml || !infoXml) throw bad('This is not the Amazon ASN spreadsheet');
  const strings = sharedStringsOf(sst);
  const req = readCells(reqXml, strings);
  const info = readCells(infoXml, strings);

  const headerCol = (re) => [...req.values()].find((c) => c.row === 4 && re.test(c.text))?.col;
  const cols = { po: headerCol(/^po number$/i), sku: headerCol(/^model number$/i) };
  if (!cols.po) throw bad('This is not the Amazon ASN spreadsheet: the "PO Number" column is missing');
  if (!cols.sku) throw bad('This is not the Amazon ASN spreadsheet: the "Model Number" column is missing');
  Object.assign(cols, { upc: headerCol(/^external id/i), asin: headerCol(/^asin$/i), confirmed: headerCol(/^confirmed$/i), previous: headerCol(/^previous asns?$/i) });
  const at = (col, row) => (col ? req.get(colName(col) + row) : undefined);

  // Box blocks: [Qty column: AMZNCC code in row 4] [Exp. Date] [Lot No.], found from the "Box N - Qty" labels of row 3.
  let qtyCols = [...req.values()].filter((c) => c.row === 3 && /^box\s*\d+\s*-\s*qty$/i.test(c.text)).map((c) => c.col);
  if (!qtyCols.length) qtyCols = [...req.values()].filter((c) => c.row === 4 && /^AMZNCC/i.test(c.text)).map((c) => c.col);
  if (!qtyCols.length) throw bad('The spreadsheet has no box columns (headers like AMZNCC...). Choose the number of cartons in Vendor Central step 2 and download it again');
  const boxes = qtyCols.sort((a, b) => a - b).map((qty, i) => {
    const code = at(qty, 4)?.text || '';
    if (!/exp/i.test(at(qty + 1, 4)?.text || '') || !/lot/i.test(at(qty + 2, 4)?.text || '')) {
      throw bad(`Box ${i + 1} does not have its Exp. Date and Lot No. columns next to it: this is not Amazon's current ASN template`);
    }
    return { index: i + 1, amzncc: code, qty_col: colName(qty), exp_col: colName(qty + 1), lot_col: colName(qty + 2) };
  });

  const rows = [];
  for (const c of [...req.values()].filter((x) => x.row >= 5 && x.col === cols.po && x.text)) {
    rows.push({
      row: c.row, po: c.text, sku: at(cols.sku, c.row)?.text || '', upc: at(cols.upc, c.row)?.text || '', asin: at(cols.asin, c.row)?.text || '',
      confirmed: at(cols.confirmed, c.row)?.num ?? 0, previous: at(cols.previous, c.row)?.num ?? 0
    });
  }
  rows.sort((a, b) => a.row - b.row);

  const b1 = req.get('B1');
  if (!b1 || !(b1.num > 0 || b1.text)) throw bad('The ASN number (cell B1 of "ASN Request") is missing from the spreadsheet');
  const asn_number = b1.num ? String(Math.round(b1.num)) : b1.text;

  // "ASN Info": each value sits right of its label.
  const refs = {};
  for (const [key, re] of Object.entries(INFO_LABELS)) {
    const label = [...info.values()].find((c) => c.text && re.test(c.text));
    if (!label) throw bad(`This is not the Amazon ASN spreadsheet: the "ASN Info" sheet has no label for ${key}`);
    refs[key] = colName(label.col + 1) + label.row;
  }
  const val = (key) => info.get(refs[key]);
  const tracking = (val('tracking')?.text || '').split(/[\s,;]+/).filter(Boolean);
  return {
    asn_number, boxes, rows, refs, paths: { request: reqPath, info: infoPath },
    info: {
      carrier: val('carrier')?.text || '', ref: val('ref')?.text || '', tracking,
      cartons: val('cartons')?.num ?? null, pallets: val('pallets')?.num ?? null, weight: val('weight')?.num ?? null, volume: val('volume')?.num ?? null
    }
  };
}

// ---------- checking a shipment against the template ----------

const LBS_PER_KG = 2.2046226218;
const CUFT_PER_CM3 = 1 / 28316.846592;
const keyOf = (po, sku) => `${String(po).trim().toUpperCase()}|${String(sku).trim().toUpperCase()}`;
const todayOf = (now) => now.toISOString().slice(0, 10);
const serialOf = (day) => { const [y, m, d] = day.split('-').map(Number); return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000); };
const wholeUp = (x) => Math.max(1, Math.ceil(Math.round(x * 1e6) / 1e6));

/** Whole-number shipment weight (lbs) and volume (cuFt) for Amazon, or null when the ERP does not know them. */
function totalsOf(s) {
  const cartons = s.cartons;
  const kg = cartons.map((c) => (c.weight_kg == null ? null : Number(c.weight_kg)));
  let weight = null;
  if (cartons.length && kg.every((w) => w != null)) weight = kg.reduce((a, w) => a + w, 0) * LBS_PER_KG;
  else if (s.estimated_weight_lbs != null) weight = Number(s.estimated_weight_lbs);
  const cuft = cartons.map((c) => (c.length_cm && c.width_cm && c.height_cm ? Number(c.length_cm) * Number(c.width_cm) * Number(c.height_cm) * CUFT_PER_CM3 : null));
  let volume = null;
  if (cartons.length && cuft.every((v) => v != null)) volume = cuft.reduce((a, v) => a + v, 0);
  else if (s.total_volume_cuft != null) volume = Number(s.total_volume_cuft);
  return { weight: weight == null ? null : wholeUp(weight), volume: volume == null ? null : wholeUp(volume) };
}

/**
 * Checks the packed shipment (getShipment output) against the template. Errors block the download.
 * Returns { errors, warnings, cartons: [{ box, carton_number, amzncc, tracking_number, items: [...] }], sheet }.
 * `sheet` holds what fill() writes (shipment date, tracking text, weight, volume).
 */
function check(s, t, { now = new Date() } = {}) {
  const errors = []; const warnings = []; const cartons = [];
  const today = todayOf(now);
  const poSet = (list) => [...new Set(list.map((p) => String(p).trim().toUpperCase()))].sort();
  const mine = poSet(s.pos.map((p) => p.po_number)); const theirs = poSet(t.rows.map((r) => r.po));
  if (mine.join() !== theirs.join()) {
    errors.push(`The spreadsheet is for PO ${theirs.join(', ') || '(none)'} but the shipment has PO ${mine.join(', ')}: choose the same POs in Vendor Central when you create the ARN`);
  }
  const sheet = { date: s.scheduled_pickup_date || s.requested_pickup_date || today, ...totalsOf(s) };
  const tracking = s.cartons.map((c) => c.tracking_number).filter(Boolean);
  sheet.tracking = tracking.join(',');

  if (t.boxes.length !== s.cartons.length) {
    errors.push(`The spreadsheet has ${t.boxes.length} box(es) but the shipment has ${s.cartons.length} carton(s): set the same carton count (${s.cartons.length}) in Vendor Central step 2 and download the spreadsheet again`);
    return { errors, warnings, cartons, sheet };
  }
  if (s.mode === 'SP' && tracking.length !== s.cartons.length) {
    errors.push(`The number of Small Parcel tracking IDs does not match the carton count (${tracking.length} tracking ID(s), ${s.cartons.length} carton(s)): enter a tracking number for every carton`);
  }
  if (sheet.weight == null) errors.push('The shipment weight is not known: enter the weight of every carton, or the estimated weight, before filling the spreadsheet');
  if (sheet.volume == null) errors.push('The shipment volume is not known: enter the size of every carton, or the total volume, before filling the spreadsheet');

  const rowByKey = new Map(t.rows.map((r) => [keyOf(r.po, r.sku), r]));
  const shipped = new Map(); // row number -> total quantity
  s.cartons.forEach((c, i) => {
    const box = t.boxes[i];
    const out = { box: box.index, carton_number: c.carton_number, amzncc: box.amzncc, tracking_number: c.tracking_number || null, items: [] };
    const byRow = new Map();
    for (const l of c.items) {
      const row = rowByKey.get(keyOf(l.po_number, l.vendor_sku));
      if (!row) { errors.push(`Carton ${c.carton_number}: PO ${l.po_number} / ${l.vendor_sku || l.asin}: This line item does not exist on the PO`); continue; }
      if (!Number.isInteger(l.quantity) || l.quantity < 0) { errors.push(`Carton ${c.carton_number}: ${l.vendor_sku}: All quantities must be non negative whole numbers`); continue; }
      (byRow.get(row.row) || byRow.set(row.row, { row, lines: [] }).get(row.row)).lines.push(l);
    }
    for (const { row, lines } of byRow.values()) {
      const lots = new Map(lines.map((l) => [`${l.lot_number}|${l.expiry_date || ''}`, l]));
      const who = `Carton ${c.carton_number}, PO ${row.po} / ${row.sku}`;
      if (lots.size > 1) {
        errors.push(`${who}: holds lots ${[...lots.values()].map((l) => l.lot_number).join(' and ')}. The spreadsheet takes one lot and one expiry date per box and line: put each lot in its own carton`);
        continue;
      }
      const { lot_number: lot, expiry_date: expiry } = lines[0];
      if (!lot) errors.push(`${who}: Please provide Lot number.`);
      if (!expiry) errors.push(`${who}: Please provide Expiry date.`);
      else if (expiry <= today) errors.push(`${who}: Expiry date should be in future. (${expiry})`);
      const qty = lines.reduce((a, l) => a + l.quantity, 0);
      shipped.set(row.row, (shipped.get(row.row) || 0) + qty);
      out.items.push({ po: row.po, sku: row.sku, row: row.row, qty, lot: lot || null, expiry: expiry || null });
    }
    cartons.push(out);
  });
  for (const r of t.rows) {
    const qty = shipped.get(r.row) || 0; const allowed = r.confirmed - r.previous;
    if (qty > allowed) errors.push(`PO ${r.po} / ${r.sku}: Can not ship more than the difference of Confirmed Quantities and Previous ASNs (${qty} to ship, ${allowed} allowed: ${r.confirmed} confirmed, ${r.previous} in earlier ASNs)`);
  }

  if (s.vc_asn && String(s.vc_asn).trim() !== t.asn_number) warnings.push(`The ASN number in the file (${t.asn_number}) differs from the one saved on the shipment (${s.vc_asn})`);
  if (s.invoice_number && t.info.ref && s.invoice_number !== t.info.ref) warnings.push(`The shipper's reference in the file (${t.info.ref}) differs from the shipment reference (${s.invoice_number})`);
  if (t.info.tracking.length && t.info.tracking.join() !== tracking.join()) warnings.push('The tracking IDs Amazon put in the file differ from the ERP ones: the file will carry the ERP tracking IDs');
  if (s.carton_id_type === 'SSCC') warnings.push('The ERP carton ID type is SSCC. The AMZNCC codes from the file are saved on the cartons; the setting is not changed');
  return { errors, warnings, cartons, sheet };
}

// ---------- filling ----------

/** The filled workbook. Throws a 400 listing the errors when check() finds any. */
function fill(buffer, s, t, opts = {}) {
  const r = check(s, t, opts);
  if (r.errors.length) { const e = bad('The spreadsheet cannot be filled'); e.details = r.errors; throw e; }
  const zip = readZip(buffer);
  const strings = new StringTable(entryData(zip, 'xl/sharedStrings.xml').toString('utf8'));
  let req = entryData(zip, t.paths.request).toString('utf8');
  let info = entryData(zip, t.paths.info).toString('utf8');
  const reqCells = readCells(req, sharedStringsOf(strings.xml));

  const used = new Map(r.cartons.flatMap((c) => c.items.map((i) => [`${c.box}|${i.row}`, i])));
  for (const box of t.boxes) {
    for (const row of t.rows) {
      const it = used.get(`${box.index}|${row.row}`);
      req = setCell(req, box.qty_col + row.row, it ? it.qty : 0, strings);
      const had = (col) => (reqCells.get(col + row.row)?.text || '') !== '';
      if (it) {
        req = setCell(req, box.exp_col + row.row, serialOf(it.expiry), strings);
        req = setCell(req, box.lot_col + row.row, it.lot, strings);
      } else {
        if (had(box.exp_col)) req = setCell(req, box.exp_col + row.row, null, strings);
        if (had(box.lot_col)) req = setCell(req, box.lot_col + row.row, null, strings);
      }
    }
  }
  const infoCells = readCells(info, sharedStringsOf(strings.xml));
  const put = (key, value) => { info = setCell(info, t.refs[key], value, strings); };
  put('date', serialOf(r.sheet.date));
  if (!infoCells.get(t.refs.carrier)?.text) put('carrier', s.carrier_scac || 'UPSN');
  if (r.sheet.tracking) put('tracking', r.sheet.tracking);
  put('cartons', s.cartons.length); put('pallets', 0); put('weight', r.sheet.weight); put('volume', r.sheet.volume);

  return writeZip(zip, {
    [t.paths.request]: Buffer.from(req, 'utf8'), [t.paths.info]: Buffer.from(info, 'utf8'), 'xl/sharedStrings.xml': Buffer.from(strings.toString(), 'utf8')
  });
}

// ---------- before Vendor Central ----------

/** What the user needs before downloading the template: carton count, tracking IDs (one per line) and missing data. */
function prep(s) {
  const tracking = s.cartons.map((c) => c.tracking_number).filter(Boolean);
  const missing = [];
  for (const c of s.cartons) {
    if (s.mode === 'SP' && !c.tracking_number) missing.push(`Carton ${c.carton_number} has no tracking number`);
    if (!c.items.length) missing.push(`Carton ${c.carton_number} is empty`);
    for (const l of c.items) {
      if (!l.lot_number) missing.push(`Carton ${c.carton_number}, ${l.vendor_sku}: no lot number`);
      if (!l.expiry_date) missing.push(`Carton ${c.carton_number}, ${l.vendor_sku}: no expiry date`);
    }
  }
  const { weight, volume } = totalsOf(s);
  if (weight == null) missing.push('No weight: enter the weight of every carton (or the estimated weight)');
  if (volume == null) missing.push('No volume: enter the size of every carton (or the total volume)');
  return { carton_count: s.cartons.length, mode: s.mode, tracking_ids: tracking, tracking_text: tracking.join('\n'), missing };
}

module.exports = { readTemplate, check, fill, prep, readZip, entryData, writeZip, crc32, serialOf };
