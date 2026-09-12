import { expect, test } from 'bun:test';
import { GO_WIRE_EMITTER_AVAILABLE } from './test/goWireArtifact';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { juicefsRuntimeRecoveryAbortHostPayload } from './juicefsRuntimeRecoveryWire';
import { juicefsCompletionEvidence, safeJuicefsCompletionResult } from './reconciler';

const hostRoot = process.env.PT_RUNTIME_RECOVERY_HOST_ROOT ?? resolve(import.meta.dir, '../../..');
const hostAgent = join(hostRoot, 'hosts/host-agent');
const sourceFiles = ['main.go', 'juicefs_runtime_recover_probe.go', 'juicefs_runtime_recover_abort.go'] as const;
const fingerprint = 'a'.repeat(64), proof = 'b'.repeat(64);
const probePayload = { operationId: 'jfop_runtime_probe_wire' };
const abortPayload = juicefsRuntimeRecoveryAbortHostPayload({ operationId: 'jfop_runtime_abort_wire', volumeId: 'vol_runtime_wire', organizationId: 'org_runtime_wire',
  namespaceFingerprint: fingerprint, volumeGeneration: 7, checkpointLeaseId: 'lease_runtime_wire', previousClientGeneration: '123e4567-e89b-12d3-a456-426614174000',
  clientGeneration: '123e4567-e89b-12d3-a456-426614174001', filesystemUuid: '123e4567-e89b-12d3-a456-426614174002',
  recoveryIncidentId: 'incident_runtime_wire', recoveryLeaseId: 'lease_recovery_wire', recoveryProofDigest: proof });

type Artifact = { sources: Record<string, string>; probe: Record<string, unknown>; status: Record<string, unknown> };

function goArtifact(): Artifact {
  // Linux can emit the artifact for a macOS Bun run. It is accepted only when
  // its production-source hashes match this checkout; no success boolean or
  // hand-maintained lookalike can satisfy the contract.
  if (process.env.PT_RUNTIME_RECOVERY_WIRE_ARTIFACT) return JSON.parse(process.env.PT_RUNTIME_RECOVERY_WIRE_ARTIFACT) as Artifact;
  const dir = mkdtempSync(join(tmpdir(), 'platinum-runtime-recovery-wire-'));
  try {
    const result = Bun.spawnSync(['go', 'test', './cmd/host-agent', '-run', '^TestJuiceFSRuntimeRecoveryWireContract$', '-count=1'], {
      cwd: hostAgent,
      env: { ...process.env, PT_JUICEFS_RUNTIME_RECOVERY_WIRE_DIR: dir,
        PT_JUICEFS_RUNTIME_RECOVERY_WIRE_PAYLOAD: JSON.stringify({ probe: probePayload, abort: abortPayload }) },
    });
    expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    return JSON.parse(readFileSync(join(dir, 'go-runtime-recovery-wire.json'), 'utf8')) as Artifact;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(!GO_WIRE_EMITTER_AVAILABLE)('actual CP runtime-abort payload decodes in Go and Go receipts satisfy CP validators', () => {
  const artifact = goArtifact();
  for (const file of sourceFiles) {
    expect(artifact.sources[file]).toBe(createHash('sha256').update(readFileSync(join(hostAgent, 'cmd', 'host-agent', file))).digest('hex'));
  }

  // The probe is made by juicefsRuntimeRecoverProbe after its actual root
  // incident/runtime hooks, then accepted by the exact reconciler validator.
  const probe = juicefsCompletionEvidence({ id: probePayload.operationId, kind: 'runtime_recovery_probe', org_id: 'org_runtime_wire', volume_id: 'vol_runtime_wire',
    target_volume_id: null, attachment_id: null, snapshot_id: null, expected: { operationId: probePayload.operationId }, payload: probePayload,
    command_op: 'volume.juicefs_runtime_recover_probe', command_status: 'done', result: artifact.probe });
  expect(probe).toMatchObject({ done: true, result: { operationId: probePayload.operationId, clientGeneration: abortPayload.clientGeneration, filesystemUuid: abortPayload.filesystemUuid } });

  // The status result is built by juicefsRuntimeRecoverAbortStatus after a
  // second runtime generation lookup. Its retained old-client attestation must
  // satisfy every immutable CP abort field, not merely `aborted: true`.
  const row: any = { kind: 'runtime_recovery_abort', volume_id: abortPayload.volumeId, target_volume_id: null, attachment_id: null, snapshot_id: null,
    expected: abortPayload, commandOp: 'volume.juicefs_runtime_recover_abort', result: artifact.status };
  expect(safeJuicefsCompletionResult(row)).toEqual({ ...abortPayload, aborted: true });
  expect(juicefsCompletionEvidence({ id: abortPayload.operationId, kind: row.kind, org_id: abortPayload.organizationId, volume_id: row.volume_id,
    target_volume_id: null, attachment_id: null, snapshot_id: null, expected: abortPayload, payload: abortPayload,
    command_op: row.commandOp, command_status: 'done', result: artifact.status })).toMatchObject({ done: true, result: { ...abortPayload, aborted: true } });
}, 120_000);
