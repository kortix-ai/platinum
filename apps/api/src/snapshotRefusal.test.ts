import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotRefusal } from './snapshotRefusal';

// The exact strings host-agent snapshot.go scrubSupportErr returns (#1619).
const HOST_UNSUPPORTED = "snapshot refused: this sandbox's template was built with an agent whose scrub_env/clear_ssh_keys leave secrets on the disk; build a new template (for example 'pt template build my-template --image <image> --wait') and snapshot a sandbox created from it, or snapshot without those flags";
const HOST_UNVERIFIABLE = 'snapshot refused: could not confirm the guest agent removes secrets for scrub_env/clear_ssh_keys: vsock: timeout';

describe('a refused scrubbed snapshot is a 4xx/503 with a code, not 500 snapshot failed', () => {
  it('an old template agent is 409 scrub_unsupported_agent', () => {
    expect(snapshotRefusal(HOST_UNSUPPORTED)).toMatchObject({ status: 409, code: 'scrub_unsupported_agent' });
  });
  it('an unanswered capability probe is a retryable 503 scrub_unverifiable', () => {
    expect(snapshotRefusal(HOST_UNVERIFIABLE)).toMatchObject({ status: 503, code: 'scrub_unverifiable' });
  });
  it('any other host failure stays a 500', () => {
    expect(snapshotRefusal('reflink: no space left on device')).toBeNull();
    expect(snapshotRefusal(null)).toBeNull();
  });
  it('the host still says what the control plane matches (scrubSupportErr)', () => {
    const go = readFileSync(join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent/snapshot.go'), 'utf8');
    expect(go).toContain("snapshot refused: this sandbox's template was built with an agent");
    expect(go).toContain('snapshot refused: could not confirm the guest agent removes secrets');
  });
  it('the snapshot route maps a failed command through snapshotRefusal', () => {
    const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
    expect(src).toContain('const refused = snapshotRefusal(cmd.errorMessage);');
  });
});
