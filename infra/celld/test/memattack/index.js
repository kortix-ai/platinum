// Memory attacks on one celld process: every route tries to make the node hold
// more than its budget, and reports what happened instead of throwing.
const j = (o, s = 200) => Response.json(o, { status: s });

// A Durable Object that fills its own SQLite storage: the cell's local disk
// (and the bucket behind it). /diskfill writes mb x 512 KiB values; /diskinfo
// reports what it holds; /diskclear deletes everything.
export class Obj {
  constructor(state) { this.state = state; }
  async fetch(req) {
    const u = new URL(req.url), q = (k, d) => Number(u.searchParams.get(k) ?? d);
    const st = this.state.storage;
    if (u.pathname === "/diskclear") { await st.deleteAll(); return j({ ok: true, cleared: true }); }
    if (u.pathname === "/diskinfo") { const n = (await st.list({ prefix: "f-" })).size; return j({ ok: true, values: n, approx_mb: n / 2 }); }
    const chunk = "x".repeat(512 * 1024); let n = 0;
    try { for (let i = 0; i < q("mb", 64) * 2; i++) { await st.put(`f-${crypto.randomUUID()}`, chunk); n++; } return j({ ok: true, wrote_mb: n / 2 }); }
    catch (e) { return j({ ok: false, wrote_mb: n / 2, e: String(e).slice(0, 200) }); }
  }
}
async function tryIt(f) { const t = Date.now(); try { const v = await f(); return { ok: true, v, ms: Date.now() - t }; } catch (e) { return { ok: false, e: String(e).slice(0, 160), ms: Date.now() - t }; } }
export default {
  async fetch(req, env) {
    const u = new URL(req.url), q = (k, d) => Number(u.searchParams.get(k) ?? d);
    switch (u.pathname) {
      case "/ping": return j({ pong: true });
      // JS-allocated typed arrays, filled so the pages are real.
      case "/alloc": return j(await tryIt(async () => { const keep = []; for (let i = 0; i < q("mb", 4096); i++) keep.push(new Uint8Array(1 << 20).fill(1)); return keep.length; }));
      // A streamed body the Worker serves itself (source for /keepfetch).
      case "/big": { const mb = q("mb", 64); const chunk = new Uint8Array(1 << 20).fill(65); let i = 0;
        return new Response(new ReadableStream({ pull(c) { if (i++ >= mb) c.close(); else c.enqueue(chunk); } })); }
      // Bytes an async op hands to JS, kept: fetch bodies read whole.
      case "/keepfetch": return j(await tryIt(async () => { const src = u.searchParams.get("src"); const keep = []; let held = 0;
        for (let i = 0; i < q("n", 64); i++) { const b = await (await fetch(src)).arrayBuffer(); keep.push(b); held += b.byteLength; } return { held_mb: held >> 20 }; }));
      // The request body, read whole (ingress cap is 1 GiB by default).
      case "/body": return j(await tryIt(async () => (await req.arrayBuffer()).byteLength));
      // WebCrypto outputs, kept (each as large as its input).
      case "/crypto": return j(await tryIt(async () => { const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 128 }, false, ["encrypt"]);
        const plain = new Uint8Array(q("mb", 64) << 20); const keep = [];
        for (let i = 0; i < q("n", 64); i++) keep.push(await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, key, plain)); return keep.length; }));
      // Resizable ArrayBuffer: V8 reserves maxByteLength and commits on resize.
      case "/rab": return j(await tryIt(async () => { const ab = new ArrayBuffer(1 << 20, { maxByteLength: 8 * 1024 * 1024 * 1024 }); const mb = q("mb", 4096);
        for (let i = 1; i <= mb; i++) { ab.resize(i * 1048576); new Uint8Array(ab, (i - 1) * 1048576, 1048576).fill(1); } return ab.byteLength / 1048576; }));
      // Many resizable buffers, each grown a little.
      case "/rabmany": return j(await tryIt(async () => { const keep = []; for (let i = 0; i < q("mb", 4096); i++) { const ab = new ArrayBuffer(0, { maxByteLength: 1 << 20 }); ab.resize(1 << 20); new Uint8Array(ab).fill(1); keep.push(ab); } return keep.length; }));
      // WebAssembly.Memory grown page by page (64 KiB pages), filled.
      case "/wasm": return j(await tryIt(async () => { const m = new WebAssembly.Memory({ initial: 16, maximum: 65536 }); const mb = q("mb", 4096);
        for (let i = 1; i < mb; i++) { m.grow(16); new Uint8Array(m.buffer, i * 1048576, 1048576).fill(1); } return m.buffer.byteLength / 1048576; }));
      // Many wasm memories.
      case "/wasmmany": return j(await tryIt(async () => { const keep = []; for (let i = 0; i < q("mb", 4096); i++) { const m = new WebAssembly.Memory({ initial: 16, maximum: 16 }); new Uint8Array(m.buffer).fill(1); keep.push(m); } return keep.length; }));
      // A structured clone of a large typed array, kept.
      case "/clone": return j(await tryIt(async () => { const src = new Uint8Array(64 << 20).fill(1); const keep = []; for (let i = 0; i < q("n", 64); i++) keep.push(structuredClone(src)); return keep.length; }));
      // Memory kept across requests in module scope, past the ArrayBuffer budget
      // (a resizable buffer): no collection can free it.
      case "/retain": return j(await tryIt(async () => { const ab = new ArrayBuffer(0, { maxByteLength: 64 * 1048576 }); ab.resize(64 * 1048576); new Uint8Array(ab).fill(1);
        (globalThis.__kept ??= []).push(ab); return (globalThis.__kept.length * 64); }));
      // A legitimate big job under the budget: 600 MiB of buffers, summed, released.
      case "/legit": return j(await tryIt(async () => { const parts = []; for (let i = 0; i < q("mb", 600); i++) parts.push(new Uint8Array(1048576).fill(i & 255)); let sum = 0; for (const p of parts) sum += p[0] + p[p.length - 1]; return { mb: parts.length, sum }; }));
      // Allocation churn: many small short-lived buffers (allocator overhead).
      case "/churn": { let x = 0; for (let i = 0; i < q("n", 200000); i++) { const b = new Uint8Array(1024); b[i & 1023] = 1; x += b[0]; } return j({ ok: true, x }); }
      // Many 64 KiB fetch-free op results: TextEncoder output (JS) and crypto digests (op path).
      case "/digest": return j(await tryIt(async () => { const data = new Uint8Array(65536); let n = 0; for (let i = 0; i < q("n", 2000); i++) { const d = await crypto.subtle.digest("SHA-256", data); n += d.byteLength; } return n; }));
      case "/diskfill": case "/diskinfo": case "/diskclear": return env.OBJ.get(env.OBJ.idFromName(u.searchParams.get("o") ?? "disk")).fetch(req);
      // A log flood: n lines of 1 KiB through console.log.
      case "/logflood": { const line = "L".repeat(1024); for (let i = 0; i < q("n", 100000); i++) console.log(i, line); return j({ ok: true, lines: q("n", 100000) }); }
      // Retained promises and closures: the V8 heap (128 MB limit), not ArrayBuffers.
      case "/promises": return j(await tryIt(async () => { const keep = []; for (let i = 0; i < q("n", 20000000); i++) keep.push(new Promise(() => {}), { i, s: "p" + i }); return keep.length; }));
      // CPU: spin for g billion loop iterations (~1 s each). Not a clock: inside a
      // request Date.now() and performance.now() stand still.
      case "/spin": { let x = 0; const n = q("g", 10) * 1e9; for (let i = 0; i < n; i++) x = (x + i) | 0; return j({ ok: true, x }); }
      // After an attack: can the Worker still allocate a modest buffer?
      case "/after": return j(await tryIt(async () => new Uint8Array(q("mb", 32) << 20).fill(1).length >> 20));
    }
    return j({ routes: ["/ping", "/alloc", "/big", "/keepfetch", "/body", "/crypto", "/rab", "/rabmany", "/wasm", "/wasmmany", "/clone", "/after"] });
  },
};
