// SSCC check digits and the GS1-128 encoder (no database).
const { gs1CheckDigit, checkDigit, isValidSscc, buildSscc } = require('../utils/sscc');
const { PATTERNS, gs1128Values, barsFor, ssccBarcodeSvg } = require('../utils/code128');

// GS1 General Specifications example: (00) 1 0614141 123456789 7
const GS1_EXAMPLE = '106141411234567897';

describe('GS1 mod-10 check digit', () => {
  test('matches published GS1 / GTIN examples', () => {
    expect(checkDigit(GS1_EXAMPLE.slice(0, 17))).toBe(7);
    expect(gs1CheckDigit('400638133393')).toBe(1); // EAN-13 4006381333931
    expect(gs1CheckDigit('03600029145')).toBe(2);  // UPC-A 036000291452
    expect(gs1CheckDigit('0000000000000000')).toBe(0);
  });

  test('isValidSscc accepts only 18 digits with the right check digit', () => {
    expect(isValidSscc(GS1_EXAMPLE)).toBe(true);
    expect(isValidSscc('106141411234567890')).toBe(false); // wrong check digit
    expect(isValidSscc('10614141123456789')).toBe(false);  // 17 digits
    expect(isValidSscc('1061414112345678A7')).toBe(false);
    expect(isValidSscc(null)).toBe(false);
    expect(() => checkDigit('123')).toThrow();
  });

  test('buildSscc pads the serial so the first 17 digits are filled', () => {
    expect(buildSscc(1, '0614141', 123456789)).toBe(GS1_EXAMPLE);
    const first = buildSscc(0, '0614141', 1);
    expect(first.slice(0, 17)).toBe('00614141000000001');
    expect(first).toHaveLength(18);
    expect(isValidSscc(first)).toBe(true);
    expect(isValidSscc(buildSscc(9, '1234567890', 42))).toBe(true);
    // A 10-digit prefix leaves 6 serial digits.
    expect(() => buildSscc(0, '1234567890', 1000000)).toThrow(/used up/);
  });
});

describe('GS1-128 (Code 128 set C + FNC1)', () => {
  test('the pattern table is well formed', () => {
    expect(PATTERNS).toHaveLength(107);
    const width = (p) => [...p].reduce((a, d) => a + Number(d), 0);
    PATTERNS.slice(0, 106).forEach((p) => { expect(p).toHaveLength(6); expect(width(p)).toBe(11); });
    expect(width(PATTERNS[106])).toBe(13);
    expect(new Set(PATTERNS).size).toBe(107);
    expect(PATTERNS[105]).toBe('211232'); // Start C
    expect(PATTERNS[102]).toBe('411131'); // FNC1
    expect(PATTERNS[106]).toBe('2331112'); // Stop
  });

  test('(00) + SSCC encodes as Start C, FNC1, digit pairs, check, Stop', () => {
    // Check worked by hand: 105 + 102x1 + 0x2 + 10x3 + 61x4 + 41x5 + 41x6 + 12x7 + 34x8 + 56x9 + 78x10 + 97x11 = 3639; 3639 mod 103 = 34
    expect(gs1128Values(`00${GS1_EXAMPLE}`)).toEqual([105, 102, 0, 10, 61, 41, 41, 12, 34, 56, 78, 97, 34, 106]);
    expect(() => gs1128Values('123')).toThrow();
  });

  test('the SVG has the quiet zones and every bar', () => {
    const { bars, width } = barsFor(gs1128Values(`00${GS1_EXAMPLE}`));
    expect(width).toBe(10 + 13 * 11 + 13 + 10); // quiet + 13 symbols + stop + quiet
    expect(bars).toHaveLength(13 * 3 + 4);
    const svg = ssccBarcodeSvg(GS1_EXAMPLE);
    expect(svg).toContain('viewBox="0 0 176 100"');
    expect(svg).toContain('width="88.00mm"');
    expect(svg.match(/<rect /g)).toHaveLength(bars.length + 1); // + white background
    expect(() => ssccBarcodeSvg('123')).toThrow();
  });
});
