// chStuckExits on the heartbeat: a newer agent reports the Cloud Hypervisors
// it killed that cannot exit (host-agent's stuck-exit watchdog). The beat is
// strict, so the field must parse, and a malformed one must be DROPPED, never
// reject the beat: a rejected beat ages the host to `lost` (the failure
// HEARTBEAT_TELEMETRY_KEYS exists to prevent).
import { expect, test } from 'bun:test';
import { parseHostHeartbeatBody } from './hosts';

const entry = { sandboxId: 'sbx_01M64RYV0QDVE3BRDBB8D05EBA', pid: 1860678, since: '2026-10-30T17:37:18Z', wchan: 'submit_bio_wait', threadsInD: 4 };

test('a stuck CH is accepted with its detail', () => {
  const b = parseHostHeartbeatBody({ chStuckExits: [entry], wedgedSandboxes: [entry.sandboxId] });
  expect(b.chStuckExits).toEqual([entry]);
  expect(b.wedgedSandboxes).toEqual([entry.sandboxId]);
});

test('a malformed list is dropped and the rest of the beat is kept', () => {
  const b = parseHostHeartbeatBody({ chStuckExits: [{ pid: 'x' }], wedgedSandboxes: [entry.sandboxId] });
  expect(b.chStuckExits).toBeUndefined();
  expect(b.wedgedSandboxes).toEqual([entry.sandboxId]);
});

test('a wchan with control characters is scrubbed', () => {
  const b = parseHostHeartbeatBody({ chStuckExits: [{ ...entry, wchan: 'submit\nbio\u001b[2J' }] });
  expect(/[\u0000-\u001f]/.test(b.chStuckExits![0]!.wchan)).toBe(false);
});
