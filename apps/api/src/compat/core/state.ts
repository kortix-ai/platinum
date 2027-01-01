// Platinum lifecycle-state string <-> vendor-neutral state.
//
// Platinum's `sandboxes.state` column is a free-form text lifecycle. Each vendor
// adapter maps NeutralState onto its own vocabulary; this centralizes the raw
// Platinum → neutral step so both vendors agree on the canonical set.

import type { NeutralState } from './types';

export function toNeutralState(raw: string | null | undefined): NeutralState {
  switch ((raw ?? '').toLowerCase()) {
    case 'provisioning':
    case 'pending':
    case 'claimed':
    case 'queued':
      return 'provisioning';
    case 'starting':
    case 'restoring':
    case 'resuming':
    // Both end in a box that is up (or stopped where it was): a client waiting
    // on a start keeps waiting through them.
    case 'unarchiving':
    case 'migrating':
      return 'starting';
    case 'running':
      return 'running';
    case 'stopping':
    case 'pausing':
      return 'stopping';
    case 'stopped':
    case 'paused':
      return 'stopped';
    case 'archiving':
      return 'archiving';
    case 'archived':
      return 'archived';
    case 'error':
    case 'failed':
    // The failure states (sandboxState.ts TERMINAL_API_SANDBOX_STATES): nothing
    // moves the box on by itself, so a client polling for 'started' must be
    // told to stop, not left waiting for ever on the default below.
    case 'failed-start':
    case 'failed-provision':
    case 'lost':
      return 'error';
    case 'deleted':
      return 'deleted';
    default:
      // Unknown/transient states are surfaced as provisioning rather than error
      // so a client polling create() keeps waiting instead of giving up.
      return 'provisioning';
  }
}
