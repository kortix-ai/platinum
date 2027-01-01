// /exec's spliced answer for a reply over 16 MiB (execLargeReply.ts) must be
// the JSON value c.json({ result, error: result.ok ? undefined : result.error,
// ...clamp }) writes, keys in the same order, for every reply the guest agent
// writes; and anything else must be refused before a byte of it is passed on,
// in time linear in its size (ExecReplyScanner).
import { expect, test } from 'bun:test';

// The read-rate window, shortened for the slow-reader case (read at import).
process.env.PT_EXEC_LARGE_REPLY_RATE_WINDOW_MS = '300';
const { ANSWER_PREFIX, answerTail, ExecReplyInvalid, ExecReplyScanner, largeReplyBody, RateWatch, scanExecReply } = await import('./execLargeReply');
/** The answer's three parts around a whole reply: what the pipe writes, piece by piece. */
const execAnswerParts = (head: { ok: unknown; error: unknown }, json: Uint8Array, extra: Record<string, unknown>) => [ANSWER_PREFIX, json, answerTail(head, extra)];

const enc = (s: string) => new TextEncoder().encode(s);
const spliced = (parts: Uint8Array[]) => {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return new TextDecoder().decode(all);
};
const viaCJson = (reply: string, extra: Record<string, unknown>) => {
  const result = JSON.parse(reply);
  return JSON.stringify({ result, error: result.ok ? undefined : result.error, ...extra });
};

const replies = [
  '{"ok":true,"stdout":"aGVsbG8=\\n","exit_code":0}',
  '{"ok":true,"exit_code":0}',
  '{"ok":false,"stdout":"x","stderr":"boom\\n","exit_code":2}',
  '{"ok":false,"exit_code":-1,"error":"timeout","timed_out":true}',
  '{"ok":false,"stdout":"say \\"ok\\":true and \\\\","error":"a \\"quoted\\" \\u2028 error \\u00e9","exit_code":1}',
  '{"stdout":"\\\\\\\\\\"","ok":false,"exit_code":127,"error":"exec: \\"nope\\": executable file not found in $PATH"}',
  ' { "ok" : true , "stdout" : "spaced" , "exit_code" : 0 } ',
  '{"exit_code":0,"stdout":"no ok key at all"}',
  '{"ok":false,"error":"","exit_code":1}',
  '{"ok":false,"error":null,"exit_code":1.5e2}',
  '{"stdout":"é中😀 \\b\\f\\n\\r\\t\\/","ok":true}',
  // An escaped member name is the name JSON.parse reads: this ok is true, so the answer has no error.
  '{"\\u006fk":true,"error":"e","stdout":"x"}',
  '{"ok":false,"\\u0065rror":"escaped name","exit_code":3}',
  '{}',
];

/** The same scan, the reply pushed in pieces split at `cut`. */
function scanInPieces(b: Uint8Array, cut: number) {
  const s = new ExecReplyScanner();
  for (let i = 0; i < b.length; i += cut) s.push(b.subarray(i, i + cut));
  return s.finish();
}

test('the spliced answer is the value c.json writes, keys in order, wherever the chunks are cut', () => {
  for (const reply of replies) {
    const b = enc(reply);
    const head = scanExecReply(b);
    for (const cut of [1, 2, 3, 7]) expect([reply, cut, scanInPieces(b, cut)]).toEqual([reply, cut, head]);
    for (const extra of [{}, { timeout_ms: 1234, timeout_ms_clamped: true }]) {
      const got = spliced(execAnswerParts(head, b, extra));
      const want = viaCJson(reply, extra);
      expect([reply, JSON.parse(got)]).toEqual([reply, JSON.parse(want)]);
      expect([reply, Object.keys(JSON.parse(got))]).toEqual([reply, Object.keys(JSON.parse(want))]);
      expect(got.includes(reply)).toBe(true);
    }
  }
});

test('ok and error are read out of the top level only', () => {
  expect(scanExecReply(enc('{"ok":false,"stdout":"\\"ok\\":true,\\"error\\":\\"no\\"","error":"real"}'))).toEqual({ ok: false, error: 'real' });
});

test('anything but a flat, well-formed reply is refused, never parsed', () => {
  const bad: Array<[string, string]> = [
    ['', 'cut off'], ['[]', 'not an object'], ['{"ok":true', 'cut off'], ['{"ok":true}}', 'bytes after'],
    ['{"ok":true} x', 'bytes after'], ['{"a":{"b":1}}', 'nested'], ['{"a":[1]}', 'nested'], ['{"ok":tru}', 'literal'],
    ['{"s":"unterminated}', 'cut off'], ['{ok:true}', 'member name'], ['{"ok":true,}', 'member name'],
    ['{"s":"a\nb"}', 'control byte'], ['{"s":"a\tb"}', 'control byte'], ['{"s":"\\x"}', 'escape'], ['{"s":"\\u12G4"}', 'escape'],
    [`{"${'k'.repeat(65)}":1}`, 'member name is too long'], ['{"n":1234567890123456789012345678901234567890}', 'literal is too long'],
    [`{"error":"${'e'.repeat(64 * 1024 + 1)}"}`, 'error member is too long'],
    [`{${Array.from({ length: 33 }, (_, i) => `"k${i}":1`).join(',')}}`, 'more than 32 members'],
  ];
  for (const [reply, why] of bad) {
    let caught: unknown;
    try { scanExecReply(enc(reply)); } catch (e) { caught = e; }
    expect([reply.slice(0, 40), caught instanceof ExecReplyInvalid]).toEqual([reply.slice(0, 40), true]);
    expect([reply.slice(0, 40), (caught as InstanceType<typeof ExecReplyInvalid>).reason]).toEqual([reply.slice(0, 40), expect.stringContaining(why)]);
  }
});

test('190 MiB of tiny members is refused at the 33rd, in milliseconds (it held the event loop 13.8 s)', () => {
  const unit = enc(',"a":1');
  const b = new Uint8Array(190 * 1024 * 1024);
  b[0] = 0x7b; b.set(enc('"z":0'), 1);
  for (let o = 6; o + unit.length < b.length; o += unit.length) b.set(unit, o);
  const s = new ExecReplyScanner();
  const t0 = performance.now();
  for (let i = 0; i < b.length; i += 64 * 1024) s.push(b.subarray(i, i + 64 * 1024));
  expect(() => s.finish()).toThrow('more than 32 members');
  expect(performance.now() - t0).toBeLessThan(500);
});

test('a 171 MiB stdout is validated in one linear pass, in 64 KiB pushes as it arrives', () => {
  const n = 171 * 1024 * 1024;
  const pre = enc('{"ok":true,"stdout":"');
  const post = enc('\\n","exit_code":0}');
  const b = new Uint8Array(pre.length + n + post.length);
  b.set(pre);
  for (let i = 0; i < n; i++) b[pre.length + i] = 65 + (i % 26);
  b.set(post, pre.length + n);
  const s = new ExecReplyScanner();
  const t0 = performance.now();
  for (let i = 0; i < b.length; i += 64 * 1024) s.push(b.subarray(i, i + 64 * 1024));
  expect(s.finish()).toEqual({ ok: true, error: undefined });
  const ms = performance.now() - t0;
  console.log(`[exec-scan] 171 MiB stdout validated in ${ms.toFixed(0)} ms`);
  expect(ms).toBeLessThan(3000);
});

/** A reply source as invmAgent.ts hands it over: chunks, then its head. */
const source = (chunks: Uint8Array[], head = { ok: true, error: undefined as unknown }, failAt = -1) => {
  let i = 0;
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i === failAt) { c.error(new Error('cut off')); return; }
      if (i < chunks.length) c.enqueue(chunks[i++]); else c.close();
    },
    cancel() { cancelled++; },
  }, { highWaterMark: 0 });
  return { src: { body, head: Promise.resolve(head) }, cancelled: () => cancelled };
};

test('the answer is the prefix, the reply as it comes, then the tail; settled once when whole', async () => {
  const chunks = [enc('{"ok":false,"stdout":"ab'), enc('cd","error":"e"'), enc(',"exit_code":1}')];
  const { src } = source(chunks, { ok: false, error: 'e' });
  const settled: boolean[] = [];
  const seen: Uint8Array[] = [];
  for await (const c of largeReplyBody(src, { timeout_ms: 5 }, (f) => settled.push(f)) as any) seen.push(c);
  expect(seen[1]).toBe(chunks[0]); // passed on as it came, never copied
  const text = spliced(seen);
  expect(JSON.parse(text)).toEqual({ result: { ok: false, stdout: 'abcd', error: 'e', exit_code: 1 }, error: 'e', timeout_ms: 5 });
  expect(settled).toEqual([false]);
});

test('a reply cut partway errors the response (never a whole-looking answer) and settles it as failed', async () => {
  const { src } = source([enc('{"ok":true,"stdout":"ab'), enc('cd')], undefined, 2);
  const settled: boolean[] = [];
  const r = largeReplyBody(src, {}, (f) => settled.push(f)).getReader();
  await r.read(); await r.read(); await r.read();
  await expect(r.read()).rejects.toThrow('cut off');
  expect(settled).toEqual([true]);
});

test('a client that cancels stops the reply at its source and settles it once, as failed', async () => {
  const { src, cancelled } = source([enc('{"ok":true,"stdout":"AAAA"}')]);
  const settled: boolean[] = [];
  const r = largeReplyBody(src, {}, (f) => settled.push(f)).getReader();
  await r.read();
  await r.cancel();
  await r.cancel().catch(() => {});
  expect(settled).toEqual([true]);
  expect(cancelled()).toBe(1);
});

test('a client that stops reading is cut after the read-rate window (300 ms here, 30 s by default), and the source stopped', async () => {
  const big = new Uint8Array(1024 * 1024).fill(0x41);
  const chunks = [enc('{"ok":true,"stdout":"'), ...Array.from({ length: 8 }, () => big), enc('"}')];
  const { src, cancelled } = source(chunks);
  const settled: boolean[] = [];
  const r = largeReplyBody(src, {}, (f) => settled.push(f)).getReader();
  await r.read();   // one piece, then nothing
  const t0 = Date.now();
  while (!settled.length && Date.now() - t0 < 3000) await Bun.sleep(20);
  expect(settled).toEqual([true]);
  expect(cancelled()).toBe(1);
  await expect(r.read()).rejects.toThrow('minimum rate');
});

test('a string that is not valid UTF-8 is refused, wherever the chunks are cut', () => {
  const wrap = (bytes: number[]) => new Uint8Array([...enc('{"ok":true,"stdout":"ab'), ...bytes, ...enc('cd"}')]);
  const bad: Array<[string, number[]]> = [
    ['a lone continuation byte', [0x80]], ['a byte never in UTF-8', [0xff]], ['an overlong NUL', [0xc0, 0x80]],
    ['an overlong 3-byte form', [0xe0, 0x80, 0x80]], ['a surrogate', [0xed, 0xa0, 0x80]], ['past U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
    ['a sequence cut by the quote', [0xe2, 0x82]],
  ];
  for (const [label, bytes] of bad) {
    for (const cut of [1, 2, 3, 64]) {
      let caught: unknown;
      try { scanInPieces(wrap(bytes), cut); } catch (e) { caught = e; }
      expect([label, cut, (caught as { reason?: string })?.reason]).toEqual([label, cut, 'invalid UTF-8 in a string']);
    }
  }
  // Every valid form, cut everywhere, passes.
  const good = wrap([...enc('é中😀\u{10FFFF}\u{E000}')]);
  for (const cut of [1, 2, 3]) expect(scanInPieces(good, cut)).toEqual({ ok: true, error: undefined });
});

test('a client reading at the floor in bursts is never cut; one at half of it is', () => {
  const MiB = 1024 * 1024;
  // Bun's sink pulls a few MiB at once and then waits for the socket: here a
  // client at 1 MiB/s whose pulls arrive as 4 MiB every 4 s (30 s window).
  const run = (burstMiB: number) => {
    let now = 0;
    let cut = 0;
    const w = new RateWatch(() => { cut++; }, { minBytesPerS: MiB, windowMs: 30_000, now: () => now, timer: false });
    for (let t = 0; t <= 180_000 && !cut; t += 1000) {
      now = t;
      if (t % 4000 === 0) w.add(burstMiB * MiB);
      w.check();
    }
    w.stop();
    return cut;
  };
  expect(run(4)).toBe(0);   // 1 MiB/s, bursty: some windows hold only 28 MiB
  expect(run(2)).toBe(1);   // 0.5 MiB/s
});
