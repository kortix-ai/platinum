// Guest-controlled telemetry strings are scrubbed + bounded at heartbeat
// ingest before they reach sandbox metadata or any CP/host log line.
//
// The in-VM runtime is root in its VM and chooses `runtimeReason` freely; the
// host-agent forwards it verbatim. Unsanitized it is a log-injection / terminal-
// escape vector for every raw-string consumer (journald, CLI, alert predicates;
// the React dashboard already auto-escapes). It must also never be able to
// reject the beat — sandboxAgentReady is not a salvageable telemetry key, so a
// rejected field would age the whole host to `lost`.
import { test, expect } from 'bun:test';
import { parseHostHeartbeatBody, sanitizeGuestText } from './hosts';

test('sanitizeGuestText strips control chars, collapses whitespace, and caps length', () => {
  // Newlines/CR (log-line forgery), NUL, TAB, and an ANSI/terminal escape all go.
  expect(sanitizeGuestText('initial_opencode_session_failed')).toBe('initial_opencode_session_failed');
  expect(sanitizeGuestText('line1\nline2\r\nline3')).toBe('line1 line2 line3');
  // NUL, TAB, ESC and BEL each become a space; the ESC that armed the SGR
  // sequence is gone, so "[31m" is now inert text, not a color command.
  expect(sanitizeGuestText('a\u0000b\tc\u001b[31mred\u0007')).toBe('a b c [31mred');
  expect(sanitizeGuestText('  padded \n reason  ')).toBe('padded reason');
  // The result carries no control characters whatsoever.
  expect(/[\u0000-\u001f\u007f-\u009f]/.test(sanitizeGuestText('x\ny\tz\u0000'))).toBe(false);
  // Length cap (generous — a real reason code survives intact above).
  const long = 'A'.repeat(5000);
  expect(sanitizeGuestText(long, 200)).toHaveLength(200);
  expect(sanitizeGuestText(long).length).toBeLessThanOrEqual(200);
});

test('a runtimeReason with embedded newlines/control chars is stored sanitized', () => {
  const body = parseHostHeartbeatBody({
    sandboxAgentReady: [{
      sandboxId: 'sbx_01KYCGYMSXSAMSCETWFMDD5A1X',
      ready: true,
      runtimeReady: false,
      runtimeReason: 'boot failed\n[fake] host host_evil marked lost\r\n\u001b[2Jcleared\u0000',
    }],
  });
  const reason = body.sandboxAgentReady![0]!.runtimeReason!;
  // No newline/CR/NUL/ESC survives to forge a log line or move a terminal cursor.
  expect(/[\u0000-\u001f\u007f-\u009f]/.test(reason)).toBe(false);
  expect(reason).not.toContain('\n');
  // The diagnostic content is preserved (readable), just flattened.
  expect(reason).toContain('boot failed');
  expect(reason).toContain('cleared');
});

test('an oversized guest runtimeReason is TRUNCATED, never rejects the whole beat', () => {
  // Regression: sandboxAgentReady is not a salvageable telemetry key, so a
  // hard `.max()` reject would throw here and 400 the host's heartbeat →
  // the host ages to `lost`. A guest must not be able to do that.
  const body = parseHostHeartbeatBody({
    // a sibling field proves the rest of the beat still parses
    cpuUsedPct: 42,
    sandboxAgentReady: [{
      sandboxId: 'sbx_01KYCGYMSXSAMSCETWFMDD5A1X',
      ready: false,
      runtimeReady: false,
      runtimeReason: 'x'.repeat(16 * 1024 * 1024),   // up to the 16 MiB body ceiling
    }],
  });
  expect(body.cpuUsedPct).toBe(42);
  expect(body.sandboxAgentReady![0]!.runtimeReason!.length).toBeLessThanOrEqual(200);
});
