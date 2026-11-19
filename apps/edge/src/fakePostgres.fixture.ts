// A Postgres the edge's own client (postgres.js, prepare:false) can talk to, so
// a test can run the real server.ts down its DATABASE route path — the path
// EU prod edges take for every request (they have no route-hint secret) and
// that no hint-based test reaches. It speaks just enough of the v3 wire
// protocol: trust auth, then the extended-query cycle postgres.js drives
// (Parse/Describe/Flush, then Bind/Execute/Sync), plus simple Query. Every
// result is text-format; the test's `answer` picks the columns and rows.
import type { Socket, TCPSocketListener } from 'bun';

export type Column = { name: string; type: number };
export type Answer = { columns: Column[]; rows: (string | null)[][] };
/** Column type oids postgres.js parses: text stays a string, jsonb is JSON.parse'd,
 *  bool ('t'/'f') becomes a boolean. */
export const TEXT = 25, JSONB = 3802, BOOL = 16;

const enc = new TextEncoder(), dec = new TextDecoder();
function msg(type: string, body: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(5 + body.length);
  out[0] = type.charCodeAt(0);
  new DataView(out.buffer).setInt32(1, 4 + body.length);
  out.set(body, 5);
  return out;
}
class W {
  parts: number[] = [];
  i16(n: number) { this.parts.push((n >> 8) & 255, n & 255); return this; }
  i32(n: number) { this.parts.push((n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255); return this; }
  str(s: string) { this.parts.push(...enc.encode(s), 0); return this; }
  bytes(b: Uint8Array) { this.parts.push(...b); return this; }
  get u8() { return Uint8Array.from(this.parts); }
}
const cstr = (b: Uint8Array, at: number): [string, number] => { let e = at; while (b[e] !== 0) e++; return [dec.decode(b.subarray(at, e)), e + 1]; };
const paramCount = (sql: string) => Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));

/**
 * `hangIf`: when it returns true for an Execute, the server goes silent on that
 * connection for good — no rows, no CommandComplete, no ReadyForQuery, nothing
 * after. That is a pooled connection whose server side died without a reset
 * reaching the client: the shape that hung two prod edges for 490 s on
 * 2026-11-11 (kortix-ai/platinum#3249). New connections are served normally.
 */
export function startFakePostgres(
  answer: (sql: string, params: (string | null)[]) => Answer,
  opts: { hangIf?: (sql: string, params: (string | null)[]) => boolean; port?: number } = {},
): { port: number; queries: { sql: string; params: (string | null)[] }[]; hung: () => number; stop: () => void } {
  let hungConns = 0;
  const queries: { sql: string; params: (string | null)[] }[] = [];
  type St = { buf: Uint8Array; started: boolean; sql: string; params: (string | null)[]; hung?: boolean };
  const reply = (s: Socket<St>, ...m: Uint8Array[]) => { for (const x of m) s.write(x); };
  const rowDesc = (cols: Column[]) => {
    if (!cols.length) return msg('n');
    const w = new W().i16(cols.length);
    for (const c of cols) w.str(c.name).i32(0).i16(0).i32(c.type).i16(-1).i32(-1).i16(0);
    return msg('T', w.u8);
  };
  const rowsOf = (a: Answer) => a.rows.map((r) => {
    const w = new W().i16(r.length);
    for (const v of r) { if (v === null) w.i32(-1); else { const b = enc.encode(v); w.i32(b.length).bytes(b); } }
    return msg('D', w.u8);
  });
  const run = (s: Socket<St>, sql: string, params: (string | null)[]) => {
    queries.push({ sql, params });
    const a = answer(sql, params);
    reply(s, ...rowsOf(a), msg('C', new W().str(/^\s*listen/i.test(sql) ? 'LISTEN' : `SELECT ${a.rows.length}`).u8));
  };
  const handle = (s: Socket<St>, type: number, body: Uint8Array) => {
    const st = s.data;
    if (st.hung) return;
    switch (String.fromCharCode(type)) {
      case 'P': { // Parse: name, query, param types
        const [, at] = cstr(body, 0); [st.sql] = cstr(body, at);
        reply(s, msg('1')); break;
      }
      case 'D': { // Describe statement: its parameters, then its columns
        const n = paramCount(st.sql);
        const w = new W().i16(n); for (let i = 0; i < n; i++) w.i32(TEXT);
        reply(s, msg('t', w.u8), rowDesc(answer(st.sql, []).columns)); break;
      }
      case 'B': { // Bind: portal, statement, formats, values
        let [, at] = cstr(body, 0); [, at] = cstr(body, at);
        const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
        const nf = dv.getInt16(at); at += 2 + 2 * nf;
        const np = dv.getInt16(at); at += 2;
        st.params = [];
        for (let i = 0; i < np; i++) {
          const len = dv.getInt32(at); at += 4;
          st.params.push(len < 0 ? null : dec.decode(body.subarray(at, at + len))); if (len > 0) at += len;
        }
        reply(s, msg('2')); break;
      }
      case 'E':
        if (opts.hangIf?.(st.sql, st.params)) { queries.push({ sql: st.sql, params: st.params }); st.hung = true; hungConns++; break; }
        run(s, st.sql, st.params); break;
      case 'S': reply(s, msg('Z', Uint8Array.of(73))); break; // Sync → ReadyForQuery idle
      case 'Q': { const [q] = cstr(body, 0); run(s, q, []); reply(s, msg('Z', Uint8Array.of(73))); break; }
      case 'X': s.end(); break;
      default: break; // Flush, Close: nothing to answer
    }
  };
  const listener: TCPSocketListener<St> = Bun.listen<St>({
    hostname: '127.0.0.1', port: opts.port ?? 0,   // a fixed port: verify/edge-fakepg.ts stands in for a host edge's database
    socket: {
      open(s) { s.data = { buf: new Uint8Array(), started: false, sql: '', params: [] }; },
      data(s, chunk) {
        const st = s.data;
        const b = new Uint8Array(st.buf.length + chunk.length); b.set(st.buf); b.set(chunk, st.buf.length);
        let at = 0;
        for (;;) {
          if (!st.started) { // StartupMessage: length, protocol, params; no type byte
            if (b.length - at < 4) break;
            const len = new DataView(b.buffer, at).getInt32(0);
            if (b.length - at < len) break;
            at += len; st.started = true;
            reply(s, msg('R', new W().i32(0).u8), msg('S', new W().str('server_version').str('16.0').u8),
              msg('K', new W().i32(4242).i32(1).u8), msg('Z', Uint8Array.of(73)));
            continue;
          }
          if (b.length - at < 5) break;
          const len = new DataView(b.buffer, at + 1).getInt32(0);
          if (b.length - at < 1 + len) break;
          handle(s, b[at]!, b.subarray(at + 5, at + 1 + len));
          at += 1 + len;
        }
        st.buf = b.slice(at);
      },
    },
  });
  return { port: listener.port, queries, hung: () => hungConns, stop: () => listener.stop(true) };
}
