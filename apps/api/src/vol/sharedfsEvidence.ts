// Missing evidence for volume files/stat refusals (KRTX-5758). No file names,
// volume IDs, endpoint URLs, credentials or provider error text leave here.
import { captureMessage, observabilityEnabled } from '../observability';

type Evidence = {
  operation: 'list' | 'stat'; outcome: 'unreachable' | 'busy' | 'failed';
  phase: 'tls_config' | 'headers' | 'response';
  cause: 'connect' | 'deadline' | 'other';
  elapsedMs: number; timeoutMs: number; attempts: number; endpointIndex: number | null;
  upstreamStatus: number | null; upstreamCode: 'volume_busy' | 'unavailable' | 'empty' | 'other';
};
// Fixed labels only: at most 18 slots, independent of volume count and traffic.
const last = new Map<string, { at: number; suppressed: number }>();
let enabled = () => false;
/** Wired at CP startup, keeping the standalone file client free of DB/config imports. */
export function configureMetadataEvidence(check: () => boolean): void { enabled = check; }
export function recordMetadataFailure(evidence: Evidence): void {
  if (!enabled() || !observabilityEnabled()) return;
  const key = `${evidence.operation}:${evidence.outcome}:${evidence.phase}`;
  const now = Date.now();
  const prev = last.get(key);
  if (prev && now - prev.at < 60_000) { prev.suppressed++; return; }
  last.set(key, { at: now, suppressed: 0 });
  captureMessage('shared volume metadata request failed', 'warning', {
    alertKey: 'vol_sharedfs_metadata_evidence', ...evidence, suppressed: prev?.suppressed ?? 0,
  });
}
