/**
 * Minimal GS1-128 encoder (Code 128 code set C + FNC1) for all-digit element strings,
 * e.g. AI (00) + SSCC. Returns symbol values or an SVG.
 *
 * Symbol: Start C (105), FNC1 (102), digit pairs as values 0-99, check symbol, Stop (106).
 * Check = (105 + sum of value x position) mod 103, positions counted from 1 after Start.
 */

// Bar/space widths (in modules) for values 0-106, from the Code 128 symbology (ISO/IEC 15417).
// Each pattern starts with a bar; 0-105 are 11 modules wide, the stop (106) is 13 with its final bar.
const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'
];
const START_B = 104;
const START_C = 105;
const FNC1 = 102;
const STOP = 106;
const QUIET_MODULES = 10;

/** Symbol values for a GS1-128 code-set-C symbol of an even-length digit string (AI + data). */
function gs1128Values(digits) {
  if (!/^\d+$/.test(digits) || digits.length % 2) throw new Error('GS1-128 set C needs an even number of digits');
  const data = [FNC1];
  for (let i = 0; i < digits.length; i += 2) data.push(Number(digits.slice(i, i + 2)));
  const check = data.reduce((sum, v, i) => sum + v * (i + 1), START_C) % 103;
  return [START_C, ...data, check, STOP];
}

/** Bars as [x, width] in modules, quiet zones included; returns { bars, width }. */
function barsFor(values) {
  const bars = [];
  let x = QUIET_MODULES;
  for (const v of values) {
    [...PATTERNS[v]].forEach((w, i) => {
      if (i % 2 === 0) bars.push([x, Number(w)]);
      x += Number(w);
    });
  }
  return { bars, width: x + QUIET_MODULES };
}

/** Symbol values for Code 128 set B (printable ASCII), e.g. an Amazon AMZNCC carton code. */
function code128BValues(text) {
  if (!/^[\x20-\x7e]+$/.test(text)) throw new Error('Code 128 set B takes printable ASCII only');
  const data = [...text].map((c) => c.charCodeAt(0) - 32);
  const check = data.reduce((sum, v, i) => sum + v * (i + 1), START_B) % 103;
  return [START_B, ...data, check, STOP];
}

function svgFor(values, label, moduleMm, heightMm) {
  const { bars, width } = barsFor(values);
  const rects = bars.map(([x, w]) => `<rect x="${x}" y="0" width="${w}" height="100"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 100" width="${(width * moduleMm).toFixed(2)}mm" `
    + `height="${heightMm}mm" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="${label}">`
    + `<rect width="${width}" height="100" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
}

/**
 * SVG for GS1-128 "(00)" + SSCC. moduleMm is the X-dimension (GS1 logistics labels: 0.495-1.016 mm),
 * heightMm the bar height (at least 31.75 mm for logistics labels).
 */
function ssccBarcodeSvg(sscc, { moduleMm = 0.5, heightMm = 32 } = {}) {
  if (!/^\d{18}$/.test(sscc)) throw new Error('An SSCC has 18 digits');
  return svgFor(gs1128Values(`00${sscc}`), `SSCC ${sscc}`, moduleMm, heightMm);
}

/** SVG for an Amazon carton code (AMZNCC...), Code 128 set B; letters and digits only. */
function amazonCartonIdSvg(id, { moduleMm = 0.4, heightMm = 25 } = {}) {
  if (!/^[A-Z0-9]+$/.test(id)) throw new Error('An Amazon carton ID is letters and digits');
  return svgFor(code128BValues(id), `Carton ID ${id}`, moduleMm, heightMm);
}

module.exports = { PATTERNS, gs1128Values, code128BValues, barsFor, ssccBarcodeSvg, amazonCartonIdSvg };
