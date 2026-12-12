// Code 39 (PO barcode on carton labels) and Code 128 set B (Amazon AMZNCC carton IDs).
const { PATTERNS, code39Bars, code39Svg } = require('../utils/code39');
const { code128BValues, amazonCartonIdSvg } = require('../utils/code128');

// Bit strings with a 2:1 wide:narrow ratio, as published for Code 39 (1 = bar, 0 = space).
const bits = (c) => [...PATTERNS[c]].map((e, i) => (i % 2 ? '0' : '1').repeat(e === 'W' ? 2 : 1)).join('');

test('character patterns match the published Code 39 table', () => {
  expect(bits('*')).toBe('100101101101');
  expect(bits('A')).toBe('110101001011');
  expect(bits('0')).toBe('101001101101');
  expect(bits('1')).toBe('110100101011');
  for (const p of Object.values(PATTERNS)) {
    expect(p).toHaveLength(9);
    expect([...p].filter((e) => e === 'W')).toHaveLength(3); // "3 of 9"
  }
  expect(new Set(Object.values(PATTERNS)).size).toBe(Object.keys(PATTERNS).length);
});

test('a PO number is framed by * and upper-cased; 5 bars per character', () => {
  const { bars, width } = code39Bars('71oeew8k');
  expect(bars).toHaveLength(10 * 5);           // * + 8 characters + *
  expect(width).toBe(10 + 10 * 15 + 9 + 10);   // quiet zones, 15 modules per character at 3:1, 9 gaps
  expect(bars[0]).toEqual([10, 1]);            // '*' starts with a narrow bar
  const svg = code39Svg('71OEEW8K');
  expect(svg).toMatch(/^<svg /);
  expect(svg).toContain('aria-label="Code 39 71OEEW8K"');
  expect(() => code39Bars('PO#1')).toThrow(/Code 39 takes/);
  expect(() => code39Bars('A*B')).toThrow();
  expect(() => code39Bars('')).toThrow();
});

test('Code 128 set B: start B, ASCII - 32, mod-103 check, stop', () => {
  // (104 + 33 x 1 + 34 x 2) mod 103 = 102
  expect(code128BValues('AB')).toEqual([104, 33, 34, 102, 106]);
  expect(amazonCartonIdSvg('AMZNCC123')).toContain('aria-label="Carton ID AMZNCC123"');
  expect(() => amazonCartonIdSvg('amzncc<1>')).toThrow();
});
