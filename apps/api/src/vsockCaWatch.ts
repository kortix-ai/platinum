// Whether the host trust bundle (PT_VSOCK_PROXY_CA, vsockCa.ts) changed on disk since this control plane read it.
//
// invmAgent.ts caches the bundle and re-reads it when this process appends a host's cert (POST
// /internal/hosts/:id/vsock-cert -> reloadVsockProxyTLS). A region with two control-plane nodes (us-east
// 2026-12-22: Orangeburg NY + Ashburn VA) keeps the two bundles in step by syncing the file, and a cert the
// OTHER node accepted reached this one's disk but never its cache: the host stayed untrusted here until a
// restart. The cache now also reloads when the file's mtime moved, looked at no more than once per `everyMs`
// so the dial path pays one stat per window, not per RPC.
import { stat as fsStat } from 'node:fs/promises';

export type CaChangeWatch = {
  /** Record the file's current mtime: call it BEFORE reading the bundle, so a write landing during the read
   *  is seen as a change at the next look (one extra reload, never a missed one). */
  loaded(): Promise<void>;
  /** True when the window has passed and the mtime differs from the one recorded by loaded(). */
  changed(): Promise<boolean>;
};

export function caChangeWatch(
  path: string,
  everyMs: number,
  mtime: (p: string) => Promise<number> = (p) => fsStat(p).then((s) => s.mtimeMs, () => -1),
  now: () => number = Date.now,
): CaChangeWatch {
  let recorded = Number.NaN;
  let lookedAt = Number.NEGATIVE_INFINITY;
  return {
    async loaded() { recorded = await mtime(path); lookedAt = now(); },
    async changed() {
      if (now() - lookedAt < everyMs) return false;
      lookedAt = now();
      return (await mtime(path)) !== recorded;
    },
  };
}
