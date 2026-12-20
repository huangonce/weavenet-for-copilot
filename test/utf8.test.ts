import { describe, expect, it } from 'vitest';
import { fitUtf8WithEllipsis, jsonStringBytes, truncateUtf8, truncateUtf8WithEllipsis, utf8ByteLength } from '../src/utf8';

it('counts the exact JSON bytes of ordinary strings, escapes and split surrogate pairs', () => {
  for (const value of ['', 'ASCII', '汉😀', '"\\', '\n\t\0\u001f', '\ud800', '\udc00', '\u2028\u2029']) {
    expect(jsonStringBytes(value)).toBe(Buffer.byteLength(JSON.stringify(value)));
  }
});

describe('utf8 truncation', () => {
  it('counts bytes, not UTF-16 code units', () => {
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('é')).toBe(2);
    expect(utf8ByteLength('中')).toBe(3);
    expect(utf8ByteLength('😀')).toBe(4);
  });

  it('returns the input unchanged when it already fits', () => {
    expect(truncateUtf8('hello', 5)).toBe('hello');
    expect(truncateUtf8('hello', 99)).toBe('hello');
    expect(truncateUtf8WithEllipsis('中文', 6)).toBe('中文');
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8])('never exceeds %i bytes and never splits a character', maxBytes => {
    for (const value of ['abcdefghij', '中文测试字符', '😀😀😀😀', 'a😀b中c']) {
      const result = truncateUtf8(value, maxBytes);
      expect(utf8ByteLength(result)).toBeLessThanOrEqual(maxBytes);
      expect(value.startsWith(result)).toBe(true);
      // A lone surrogate means a character was split.
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(result)).toBe(false);
    }
  });

  it('drops a whole emoji instead of keeping half of it', () => {
    expect(truncateUtf8('a😀', 4)).toBe('a');
    expect(truncateUtf8('a😀', 5)).toBe('a😀');
  });

  it('appends an ellipsis within the byte budget', () => {
    const result = truncateUtf8WithEllipsis('abcdefghij', 6);
    expect(result.endsWith('…')).toBe(true);
    expect(utf8ByteLength(result)).toBeLessThanOrEqual(6);
  });

  it('falls back to plain truncation when the budget cannot hold an ellipsis', () => {
    expect(truncateUtf8WithEllipsis('abcdefghij', 2)).toBe('ab');
    expect(fitUtf8WithEllipsis('abcdefghij', 2)).toBe('ab');
  });

  it('trims trailing whitespace before the ellipsis when fitting', () => {
    expect(fitUtf8WithEllipsis('abc   defg', 9)).toBe('abc…');
  });
});
