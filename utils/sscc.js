/**
 * GS1 SSCC (Serial Shipping Container Code), 18 digits:
 *   extension digit (1) + GS1 company prefix (7-10) + serial reference (zero-padded so the
 *   first 17 digits are filled) + mod-10 check digit.
 * Serials come from the sscc_serial_seq sequence, so numbers are never reused.
 */
const { httpError } = require('./stock');

const PREFIX_KEY = 'gs1_company_prefix';
const EXTENSION_KEY = 'sscc_extension_digit';

/**
 * GS1 mod-10 check digit (same algorithm as GTIN): from the rightmost digit leftwards,
 * weights 3, 1, 3, 1, ...; the check digit brings the weighted sum up to a multiple of 10.
 */
function gs1CheckDigit(digits) {
  if (!/^\d+$/.test(digits)) throw new Error('Digits only');
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    const d = Number(digits[digits.length - 1 - i]);
    sum += d * (i % 2 === 0 ? 3 : 1);
  }
  return (10 - (sum % 10)) % 10;
}

function checkDigit(digits17) {
  if (!/^\d{17}$/.test(digits17)) throw new Error('An SSCC check digit needs exactly 17 digits');
  return gs1CheckDigit(digits17);
}

function isValidSscc(sscc) {
  return typeof sscc === 'string' && /^\d{18}$/.test(sscc) && checkDigit(sscc.slice(0, 17)) === Number(sscc[17]);
}

/** Build an SSCC from its parts (no database). */
function buildSscc(extensionDigit, companyPrefix, serial) {
  const serialDigits = 16 - companyPrefix.length;
  const ref = String(serial);
  if (ref.length > serialDigits) {
    throw httpError(409, `SSCC serial numbers for company prefix ${companyPrefix} are used up (${serialDigits} digits); a longer prefix range is needed`);
  }
  const first17 = `${extensionDigit}${companyPrefix}${ref.padStart(serialDigits, '0')}`;
  return `${first17}${checkDigit(first17)}`;
}

async function ssccSettings(db) {
  const { rows } = await db.query('SELECT key, value FROM app_settings WHERE key = ANY($1)', [[PREFIX_KEY, EXTENSION_KEY]]);
  const v = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    gs1_company_prefix: v[PREFIX_KEY] || null,
    sscc_extension_digit: v[EXTENSION_KEY] != null && v[EXTENSION_KEY] !== '' ? Number(v[EXTENSION_KEY]) : 0
  };
}

/** The next unused SSCC. */
async function nextSscc(client) {
  const { gs1_company_prefix: prefix, sscc_extension_digit: ext } = await ssccSettings(client);
  if (!prefix || !/^\d{7,10}$/.test(prefix)) throw httpError(409, 'Set the GS1 company prefix in Amazon settings');
  const { rows: [{ serial }] } = await client.query("SELECT nextval('sscc_serial_seq')::text AS serial");
  return buildSscc(ext, prefix, serial);
}

module.exports = { gs1CheckDigit, checkDigit, isValidSscc, buildSscc, nextSscc, ssccSettings, PREFIX_KEY, EXTENSION_KEY };
