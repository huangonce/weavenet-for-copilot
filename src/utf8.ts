/** UTF-8 helpers shared by byte-budgeted text paths. */

/** Count the exact compact JSON bytes including quotes and lone surrogate escapes. */
export function jsonStringBytes(value: string): number {
  return utf8ByteLength(JSON.stringify(value));
}

/** Each UTF-16 code unit contributes between one and three UTF-8 bytes. */
export function exceedsUtf8Bytes(value: string, limit: number): boolean {
  return value.length > limit || (value.length * 3 > limit && utf8ByteLength(value) > limit);
}

export function truncateUtf8WithEllipsis(value: string, maxBytes: number): string {
  if (!exceedsUtf8Bytes(value, maxBytes)) return value;
  const ellipsis = '…';
  const ellipsisBytes = utf8ByteLength(ellipsis);
  if (maxBytes < ellipsisBytes) return truncateUtf8(value, maxBytes);
  return `${truncateUtf8(value, maxBytes - ellipsisBytes)}${ellipsis}`;
}

export function fitUtf8WithEllipsis(value: string, maxBytes: number): string {
  const ellipsis = '…';
  const ellipsisBytes = utf8ByteLength(ellipsis);
  if (maxBytes < ellipsisBytes) return truncateUtf8(value, maxBytes);
  const prefix = truncateUtf8(value, maxBytes - ellipsisBytes).trimEnd();
  return `${prefix}${ellipsis}`;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const candidate = value.length > maxBytes ? value.slice(0, maxBytes) : value;
  if (!exceedsUtf8Bytes(value, maxBytes)) return value;
  let lower = 0;
  let upper = candidate.length;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (utf8ByteLength(candidate.slice(0, middle)) <= maxBytes) lower = middle;
    else upper = middle - 1;
  }
  let end = lower;
  if (end > 0 && end < candidate.length && isHighSurrogate(candidate.charCodeAt(end - 1))) end -= 1;
  return candidate.slice(0, end);
}

export function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xD800 && codeUnit <= 0xDBFF;
}

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}
