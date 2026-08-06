// The access log must not be forgeable by an unauthenticated stranger.
//
// A request log was added to the CP on 2026-08-06. It runs BEFORE auth, and Hono
// returns c.req.path PERCENT-DECODED — so %0a arrives as a real newline, and
// journald splits stdout on newlines. One unauthenticated request could
// therefore write a SECOND, clean, entirely forged record into the access log.
//
// Proven against production by a security pass the same day:
//
//   curl 'https://api.platinum.dev/v1/ZZPROBE%0a%5breq%5d%20POST%20/v1/sandboxes%20201%2042ms%20org:<victim>'
//   → 401, and the journal gained a standalone line attributing a successful
//     sandbox creation to ANOTHER ORG, indistinguishable from a real entry.
//
// %1b escapes survived too, so a terminal reading the journal could be driven
// with ANSI. This is the log an operator greps during an incident; a forgeable
// one is worse than no log at all.
//
// The original truncation was a DISK-amplification defence (journald here runs
// ForwardToSyslog=yes, so every line is written twice) and does nothing about
// control characters. Both are needed, so both are pinned here.

import { describe, test, expect } from 'bun:test';

// Verbatim from apps/api/src/server.ts.
const scrub = (s: string) => s.replace(/[\u0000-\u001f\u007f]/g, '\uFFFD');
const capPath = (raw: string) => {
  const clean = scrub(raw);
  return clean.length > 120 ? clean.slice(0, 120) + '…' : clean;
};
const logLine = (method: string, raw: string, status: number, ms: number, who: string) =>
  `[req] ${scrub(String(method)).slice(0, 12)} ${capPath(raw)} ${status} ${ms}ms ${who}`;

const NL = String.fromCharCode(10);   // LF - journald splits records on this
const CR = String.fromCharCode(13);   // CR
const ESC = String.fromCharCode(27);  // ESC - drives ANSI on a reader's terminal

describe('access-log injection', () => {
  test('THE ATTACK: a forged second record cannot be produced', () => {
    const attack = `/v1/ZZPROBE${NL}[req] POST /v1/sandboxes 201 42ms org:org_01KVDMYEB346WAG99JHYHHEP1T`;
    const line = logLine('GET', attack, 401, 3, 'anon');
    // journald splits on newline — one request must yield exactly one record.
    expect(line.split(NL)).toHaveLength(1);
    expect(line.includes(NL)).toBe(false);
  });

  test('every control character journald or a terminal reacts to is neutralised', () => {
    for (const ch of [NL, CR, String.fromCharCode(0), ESC, String.fromCharCode(7), String.fromCharCode(11), String.fromCharCode(127)]) {
      const line = logLine('GET', `/v1/a${ch}b`, 401, 1, 'anon');
      expect(line.includes(ch)).toBe(false);
      expect(line.split(NL)).toHaveLength(1);
    }
  });

  test('the METHOD is attacker-controlled too, and is scrubbed and bounded', () => {
    // It is an arbitrary token off the wire, not a fixed enum.
    const line = logLine(`GET${NL}[req] POST /v1/sandboxes 201 1ms org:victim`, '/v1/x', 401, 1, 'anon');
    expect(line.split(NL)).toHaveLength(1);
    expect(line.includes(NL)).toBe(false);
  });

  test('an ANSI escape cannot reach a terminal reading the journal', () => {
    expect(logLine('GET', `/v1/${ESC}[31mRED`, 401, 1, 'anon').includes(ESC)).toBe(false);
  });

  test('tampering stays VISIBLE rather than being silently swallowed', () => {
    // U+FFFD keeps the line readable while making it obvious something was sent
    // that does not belong in a URL. Dropping the bytes would hide the attempt.
    expect(capPath(`/v1/a${NL}b`)).toContain('�');
  });

  test('legitimate paths are byte-for-byte unchanged', () => {
    for (const p of [
      '/v1/sandboxes',
      '/v1/sandboxes/sbx_01KZBSDBA3ZVTA32Y5764M5VE7/exec',
      '/internal/admin/overview.json',
      '/v1/templates/from-build',
      '/health',
    ]) {
      expect(capPath(p)).toBe(p);
    }
  });

  test('the disk-amplification cap still applies, and AFTER scrubbing', () => {
    // Order matters: scrubbing first means a flood of control bytes cannot be
    // used to smuggle extra length past the cap.
    expect(capPath('/v1/' + 'a'.repeat(400))).toHaveLength(121);
    const sneaky = '/v1/' + NL.repeat(400);
    expect(capPath(sneaky)).toHaveLength(121);
    expect(capPath(sneaky).split(NL)).toHaveLength(1);
  });

  test('a unicode path is not mangled by the scrub', () => {
    // Only C0/DEL are stripped; ordinary non-ASCII must survive.
    expect(capPath('/v1/café-日本')).toBe('/v1/café-日本');
  });
});
