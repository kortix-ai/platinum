// ── THE BUN RUNTIME FLOOR ────────────────────────────────────────────────────
//
// Streamed HTTP responses are only bounded on Bun >= 1.4.2. On 1.3.14 a client
// that stops reading does not stop the server pulling: a pull-based
// ReadableStream response was read to completion into native memory (256 MiB
// produced, ~800 MiB RSS for one stalled socket), and a client disconnect never
// reached the stream's cancel(). On 1.4.2 the same stream stops at the socket's
// writable edge (~7.5 MiB) and cancel() fires on disconnect.
//
// So a process that streams response bodies refuses to boot below the floor.
// It is a floor, not a pin: a later patch release must not crash-loop the fleet.
// PT_ALLOW_UNSUPPORTED_BUN=1 boots anyway, loudly, for local development only.
//
// A caller may choose `onUnsupported: 'warn'` instead of refusing. The edge
// does: it is the only :80 listener on its host, so a refusal there is every
// preview on the host down (systemd trips its start limit), while an old Bun
// only degrades memory under stalled readers. The CP keeps refusing: a
// blue-green swap health-gates the new colour and rolls back.
//
// This file is kept byte-identical in apps/api/src and apps/edge/src. It must
// never run the check at import: unit tests import it under other runtimes.

export const MIN_BUN_VERSION = '1.4.2';

/** Numeric major.minor.patch; a prerelease or build suffix is ignored. Null when unparseable. */
export function parseBunVersion(version: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(version).trim());
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number];
  return parts.every((n) => Number.isSafeInteger(n)) ? parts : null;
}

/** True when `actual` is at or above `min`. An unparseable version is never supported. */
export function bunAtLeast(min: string = MIN_BUN_VERSION, actual: string = currentBunVersion()): boolean {
  const want = parseBunVersion(min);
  const have = parseBunVersion(actual);
  if (!want || !have) return false;
  for (let i = 0; i < 3; i++) {
    if (have[i] !== want[i]) return have[i] > want[i];
  }
  return true;
}

function currentBunVersion(): string {
  return typeof Bun === 'undefined' ? '0.0.0' : Bun.version;
}

/**
 * Throw when this runtime is below the floor. Call it from process boot only.
 * Returns true when the runtime is supported, false when the escape hatch (or
 * `onUnsupported: 'warn'`) let an unsupported runtime continue.
 */
export function assertSupportedBunRuntime(
  actual: string = currentBunVersion(),
  env: Record<string, string | undefined> = process.env,
  warn: (message: string) => void = console.warn,
  options: { onUnsupported?: 'refuse' | 'warn' } = {},
): boolean {
  if (bunAtLeast(MIN_BUN_VERSION, actual)) return true;
  const message = `Bun ${actual} is below the ${MIN_BUN_VERSION} floor: streamed HTTP responses are unbounded ` +
    `when a client stops reading. Install it with: curl -fsSL https://bun.sh/install | bash -s "bun-v${MIN_BUN_VERSION}"`;
  if (options.onUnsupported === 'warn') {
    warn(`[runtime] WARNING ${message} (continuing: this process serves degraded rather than not at all)`);
    return false;
  }
  if (env.PT_ALLOW_UNSUPPORTED_BUN === '1') {
    warn(`[runtime] WARNING ${message} (continuing because PT_ALLOW_UNSUPPORTED_BUN=1; never set this in production)`);
    return false;
  }
  throw new Error(message);
}
