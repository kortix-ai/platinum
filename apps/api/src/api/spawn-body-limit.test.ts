// 2026-08-07, three customer creates refused in twelve seconds:
//
//   POST /v1/sandboxes -> 413 {"error":"request body too large","max_bytes":262144}
//
// Those refusals also tripped the user_denied alert ("8 user request(s)
// REFUSED"), so one undersized constant produced both a broken customer flow
// and a page. The cap's own comment claimed "the realistic upper bound for the
// entire body is well under 64 KiB" — metadata IS capped at 16 KiB, but envVars
// and env are records of strings with no cap of their own, and a config blob or
// key bundle passed through them clears 256 KiB easily.
import { describe, test, expect } from 'bun:test';

const SRC = await Bun.file('src/api/sandboxes.ts').text();

describe('the spawn body cap', () => {
  test('admits a create a customer legitimately makes', () => {
    const m = SRC.match(/const SPAWN_BODY_MAX = ([\d *]+);/);
    expect(m, 'the cap must still exist — unbounded bodies are the DoS this guards').not.toBeNull();
    const cap = eval(m![1]) as number;
    // The refused traffic was over 256 KiB. Anything at or below that reinstates
    // the outage.
    expect(cap).toBeGreaterThan(256 * 1024);
    // And it stays bounded: this exists so one payload cannot be parsed into a
    // JS object big enough to hurt the process.
    expect(cap).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  test('the 413 tells the caller what to shrink', () => {
    // A 413 carrying only a byte count leaves them guessing which field is the
    // problem, which is how a customer ends up retrying the same body.
    // Anchored on the DECLARATION, as the parse-order test below is: a bare
    // 'SPAWN_BODY_MAX' also matches the env-patch doc comment that cites it
    // (#1329), which sits a thousand lines earlier and made this read a block
    // of unrelated code.
    const i = SRC.indexOf('const SPAWN_BODY_MAX');
    const block = SRC.slice(i, i + 1600);
    expect(block).toContain('payload_too_large');
    expect(block).toMatch(/hint/);
    expect(block).toMatch(/files API/);
  });

  test('the check still runs BEFORE the body is parsed', () => {
    // Rejecting after parse would defeat the point: the parse is the expensive
    // step being defended against.
    const i = SRC.indexOf('const SPAWN_BODY_MAX');
    const parseAt = SRC.indexOf('await c.req.json()', i);
    const rejectAt = SRC.indexOf('413', i);
    expect(rejectAt).toBeGreaterThan(-1);
    if (parseAt > -1) expect(rejectAt).toBeLessThan(parseAt);
  });
});
