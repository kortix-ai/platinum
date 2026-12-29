// Whose VM a row of app_vms is, for the traces it sends (api/otlp.ts). Every
// VM of an installation can ask at the same time, when a control plane starts,
// and what they wait for is the same few database connections that serve
// everyone else. So a few are looked up at a time and nobody waits in line:
// one that is told to come back does, as every SDK does after a 503.
//
// An answer is kept for KNOWN_MS. For that long a VM that was deleted can still
// send, and one that another release took over, as going back to a release that
// still runs does (apps/deploys.ts adoptVm), has its spans under the release
// before. Nothing tells the other control planes sooner.
import type { Sender } from '../telemetry/spans';

export const KNOWN_MS = 30_000;
/** Lookups at a time: half of the smallest pool a control plane has for its requests. */
export const LOOKUPS = 4;
/** What is kept of them, by the length of the secrets, which is nearly all of it: a release can have 256 KiB. */
const KNOWN_BYTES = 16 * 1024 * 1024, EACH = 512;

/** `null` secrets: one of them cannot be read, or there are too many to look for. */
export type Known = Omit<Sender, 'secrets'> & { secrets: string[] | null };

export function senders(lookUp: (vmId: string) => Promise<Known | null>, max = KNOWN_BYTES) {
  const known = new Map<string, { at: number; bytes: number; sender: Promise<Known | null> }>();
  let looking = 0, held = 0;
  const forget = (vmId: string) => { const k = known.get(vmId); if (k) { known.delete(vmId); held -= k.bytes; } };
  return {
    /** Null: too many are being looked up. Only ids we signed come here, so what is asked for is bounded by what exists. */
    of(vmId: string): Promise<Known | null> | null {
      const was = known.get(vmId), at = Date.now();
      if (was && at - was.at < KNOWN_MS) return was.sender;
      if (looking >= LOOKUPS) return null;
      forget(vmId);
      const k = { at, bytes: EACH, sender: Promise.resolve<Known | null>(null) };
      const keep = (bytes: number) => {
        // It can have been forgotten meanwhile, to make room.
        if (known.get(vmId) !== k) return;
        held += bytes - k.bytes; k.bytes = bytes;
        // The oldest first, and itself where it alone is too much.
        for (const old of known.keys()) { if (held <= max) return; forget(old); }
      };
      looking++;
      k.sender = lookUp(vmId).finally(() => { looking--; });
      known.set(vmId, k); held += k.bytes; keep(k.bytes);
      k.sender.then((s) => keep(EACH + (s?.secrets ?? []).reduce((n, x) => n + 2 * x.length, 0)), () => { if (known.get(vmId) === k) forget(vmId); });
      return k.sender;
    },
    holds: () => ({ vms: known.size, bytes: held }),
  };
}
