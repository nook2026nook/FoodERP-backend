const { parseCsv } = require('../utils/csv');

describe('parseCsv (RFC 4180)', () => {
  test('plain rows, CRLF, LF and no final newline', () => {
    expect(parseCsv('a,b\r\n1,2\n3,4')).toEqual([['a', 'b'], ['1', '2'], ['3', '4']]);
  });
  test('quoted fields keep commas and newlines', () => {
    expect(parseCsv('a,"b,c","line1\nline2"\r\nx,y,z\r\n')).toEqual([['a', 'b,c', 'line1\nline2'], ['x', 'y', 'z']]);
  });
  test('"" is an escaped quote', () => {
    expect(parseCsv('"say ""hi""",2')).toEqual([['say "hi"', '2']]);
  });
  test('a leading BOM is dropped', () => {
    expect(parseCsv('﻿PO ID,ARN\n1,2')[0]).toEqual(['PO ID', 'ARN']);
  });
  test('empty fields, trailing comma and blank lines', () => {
    expect(parseCsv('a,,c,\n\n,,,\nd,e,f,\n')).toEqual([['a', '', 'c', ''], ['d', 'e', 'f', '']]);
  });
  test('an empty quoted field and a quote inside an unquoted field', () => {
    expect(parseCsv('"",5" pan,x')).toEqual([['', '5" pan', 'x']]);
  });
  test('an unterminated quote is an error', () => {
    expect(() => parseCsv('a,"b')).toThrow(/never closes/);
  });
  test('empty text gives no rows', () => {
    expect(parseCsv('')).toEqual([]);
  });
});
