// A stopped or deleted browser closes its open CDP connections at once.
//
// A browser's CDP URL is a private preview URL of its sandbox's port 3000 (image.ts BROWSER_PORT).
// A stop freezes the guest, and the preview proxy kept a client's socket open into it: every
// command timed out, for 65-120 s on Dev, past a pause and even a delete, until a later resume
// reset it.
//
// The stops that claim their sandbox (sandboxStopAdmission.ts: an API pause, the idle timeout,
// the max_duration expiry, a spend cap, a restart, a drain) do it in one statement, and the claim
// says whether the sandbox is a browser's. The claiming process then closes that sandbox's sockets
// on the CDP port (sandboxProxy.ts closePreviewSockets), with STOP_CLOSE: the open ones, and those
// still in their handshake, whose route was read before the stop, as they open. Nothing about the
// grant changes: the URL that opened a socket stays valid, and connecting with it again wakes the
// browser (docs/browsers-manage.md). A delete re-judges a browser's sockets against the deleted route
// (api/sandboxes.ts DELETE /:id, sandboxProxy.ts forgetRoute), which grants nothing. Two stops
// skip the claim and close nothing here: a cold migration (migration.ts) and the reconciler's
// fix-up of two sandboxes on one guest IP.
//
// Re-judging alone (forgetRoute) closes nothing on a stop: a socket is closed only when its grant
// is gone, and a stop leaves the port exposed and its tokens current.
//
// Only the claiming process closes its sockets: another control-plane process is not told (as for
// a rotate, sandboxProxy.ts rejudgeProxySockets). Each region runs one control-plane process today,
// apart from the other colour during a blue-green handover, whose sockets stay open as before.
//
// Only a browser's sandbox, and only its CDP port: no other sandbox's preview sockets change.
//
// A leaf module (drizzle only), so the stop claim and the sandbox route load it without the
// browsers code.

import { sql, type SQL } from 'drizzle-orm';

/** The CDP port: image.ts BROWSER_PORT (cdpClose.test.ts pins them equal). */
export const CDP_PORT = 3000;

/** How a stop closes a CDP socket: 1012 (service restart). A Bun server's 1001 reaches the client
 *  as 1000 (apps/edge/src/wsProxy.ts relayedClose). The reason names no next step: a resume after
 *  a spend-cap stop is refused. */
export const STOP_CLOSE = { code: 1012, reason: 'the browser is stopping' } as const;

/** Whether a sandbox is a browser's: metadata.browser_id, which only the browsers service sets
 *  (api/sandboxes.ts serviceMetadataOf). */
export function isBrowserSandbox(metadata: unknown): boolean {
  return typeof (metadata as { browser_id?: unknown } | null | undefined)?.browser_id === 'string';
}

/** isBrowserSandbox in SQL, on the row a statement updates or returns. */
export function browserSandboxSql(): SQL {
  return sql`(jsonb_typeof(metadata -> 'browser_id') = 'string')`;
}
