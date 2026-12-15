/**
 * Small RFC 4180 CSV parser (no dependency).
 * Handles a leading BOM, CRLF / LF / CR line ends, quoted fields with commas and newlines,
 * "" as an escaped quote, and a missing final newline. Rows with no data at all are dropped.
 * Returns an array of rows; each row is an array of strings. Throws on an unterminated quote.
 */
function parseCsv(text) {
  const src = String(text ?? '').replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  const endField = () => { row.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (row.some((f) => f.trim() !== '')) rows.push(row);
    row = [];
  };

  while (i < src.length) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += c; i += 1; continue;
    }
    if (c === '"' && field === '') { inQuotes = true; i += 1; continue; }
    if (c === ',') { endField(); i += 1; continue; }
    if (c === '\r') { endRow(); i += src[i + 1] === '\n' ? 2 : 1; continue; }
    if (c === '\n') { endRow(); i += 1; continue; }
    field += c; i += 1;
  }
  if (inQuotes) throw Object.assign(new Error('The CSV has a quoted field that never closes'), { status: 400 });
  if (field !== '' || row.length) endRow();
  return rows;
}

module.exports = { parseCsv };
