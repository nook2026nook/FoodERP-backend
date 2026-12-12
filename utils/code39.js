/**
 * Minimal Code 39 encoder (the PO barcode on Amazon carton labels), as SVG.
 * Each character is 9 elements (bar, space, bar, ... bar), 3 of them wide; characters are
 * separated by one narrow space and the symbol is framed by '*' start/stop characters.
 * No check character (it is optional in Code 39).
 */

// N = narrow, W = wide, in bar/space order (ISO/IEC 16388).
const PATTERNS = {
  0: 'NNNWWNWNN', 1: 'WNNWNNNNW', 2: 'NNWWNNNNW', 3: 'WNWWNNNNN', 4: 'NNNWWNNNW',
  5: 'WNNWWNNNN', 6: 'NNWWWNNNN', 7: 'NNNWNNWNW', 8: 'WNNWNNWNN', 9: 'NNWWNNWNN',
  A: 'WNNNNWNNW', B: 'NNWNNWNNW', C: 'WNWNNWNNN', D: 'NNNNWWNNW', E: 'WNNNWWNNN',
  F: 'NNWNWWNNN', G: 'NNNNNWWNW', H: 'WNNNNWWNN', I: 'NNWNNWWNN', J: 'NNNNWWWNN',
  K: 'WNNNNNNWW', L: 'NNWNNNNWW', M: 'WNWNNNNWN', N: 'NNNNWNNWW', O: 'WNNNWNNWN',
  P: 'NNWNWNNWN', Q: 'NNNNNNWWW', R: 'WNNNNNWWN', S: 'NNWNNNWWN', T: 'NNNNWNWWN',
  U: 'WWNNNNNNW', V: 'NWWNNNNNW', W: 'WWWNNNNNN', X: 'NWNNWNNNW', Y: 'WWNNWNNNN',
  Z: 'NWWNWNNNN', '-': 'NWNNNNWNW', '.': 'WWNNNNWNN', ' ': 'NWWNNNWNN', $: 'NWNWNWNNN',
  '/': 'NWNWNNNWN', '+': 'NWNNNWNWN', '%': 'NNNWNWNWN', '*': 'NWNNWNWNN'
};
const WIDE = 3;          // wide:narrow ratio (2.0-3.0 allowed; 3 scans best)
const QUIET_MODULES = 10;

/** Bars as [x, width] in modules for '*' + text + '*', quiet zones included; returns { bars, width }. */
function code39Bars(text) {
  const value = String(text).toUpperCase();
  if (!value || [...value].some((c) => c === '*' || !PATTERNS[c])) {
    throw new Error('Code 39 takes 0-9, A-Z, space and - . $ / + %');
  }
  const bars = [];
  let x = QUIET_MODULES;
  [...`*${value}*`].forEach((c, n) => {
    if (n) x += 1; // inter-character gap
    [...PATTERNS[c]].forEach((e, i) => {
      const w = e === 'W' ? WIDE : 1;
      if (i % 2 === 0) bars.push([x, w]);
      x += w;
    });
  });
  return { bars, width: x + QUIET_MODULES };
}

function code39Svg(text, { moduleMm = 0.3, heightMm = 12 } = {}) {
  const { bars, width } = code39Bars(text);
  const rects = bars.map(([x, w]) => `<rect x="${x}" y="0" width="${w}" height="100"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} 100" width="${(width * moduleMm).toFixed(2)}mm" `
    + `height="${heightMm}mm" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="Code 39 ${String(text).toUpperCase()}">`
    + `<rect width="${width}" height="100" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
}

module.exports = { PATTERNS, code39Bars, code39Svg };
