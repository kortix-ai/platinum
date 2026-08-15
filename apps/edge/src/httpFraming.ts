export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`request body exceeds ${limit} bytes`);
    this.name = 'BodyTooLargeError';
  }
}

export async function readBoundedBody(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<{ chunks: Uint8Array[]; total: number }> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return { chunks, total };
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel(new BodyTooLargeError(limit));
        throw new BodyTooLargeError(limit);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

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
