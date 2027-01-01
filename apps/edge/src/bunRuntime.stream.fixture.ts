// A pure runtime control: no edge forwarder, guest producer, database or credentials.
// Two copies run concurrently so socket contention is real, not a mocked drain.
const TOTAL_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const block = new Uint8Array(CHUNK_BYTES);
let completed = 0;
let failed = false;
const waves: Array<Array<number | string>> = [];
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  fetch() {
    let sent = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === TOTAL_BYTES) { completed++; controller.close(); return; }
        // Fresh allocations rule out producer buffer reuse as a cause of bad wire.
        const bytes = block.slice();
        sent += bytes.byteLength;
        controller.enqueue(bytes);
      },
    }, { highWaterMark: 256 * 1024, size: (bytes) => bytes?.byteLength ?? 0 }));
  },
});
try {
  for (let wave = 0; wave < 4; wave++) {
    const outcomes = await Promise.allSettled(Array.from({ length: 4 }, async (_, slot) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/${wave}/${slot}`);
      const bytes = (await response.arrayBuffer()).byteLength;
      if (response.status !== 200 || bytes !== TOTAL_BYTES) {
        throw new Error(`wave=${wave} slot=${slot} status=${response.status} bytes=${bytes}`);
      }
      return bytes;
    }));
    // Keep the reproducer's allocation lifetime: retaining complete bodies or
    // scanning them while other readers run can hide the framing race. Payload
    // ordering/content are covered by the separate edge checksum regressions.
    const values = outcomes.map((outcome) => outcome.status === 'fulfilled' ? outcome.value : String(outcome.reason));
    waves.push(values);
    if (values.some((value) => typeof value !== 'number')) { failed = true; break; }
  }
} finally {
  await server.stop(true);
}
console.log(JSON.stringify({ bun: Bun.version, waves, completed, pendingAfterStop: server.pendingRequests }));
if (failed) process.exitCode = 1;

export {};
