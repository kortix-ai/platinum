export function parseChunkSizeLine(bytes: Uint8Array): number {
  const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!/^[0-9A-Fa-f]+(?:;[\x20-\x7e]+)?$/.test(line)) {
    throw new Error('malformed upstream chunk-size line');
  }
  const size = Number.parseInt(line.split(';', 1)[0], 16);
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error('upstream chunk size is outside the safe integer range');
  }
  return size;
}
