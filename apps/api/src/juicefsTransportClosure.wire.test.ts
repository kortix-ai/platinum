import { expect, test } from 'bun:test';
import { GO_WIRE_EMITTER_AVAILABLE } from './test/goWireArtifact';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseHostHeartbeatBody } from './api/hosts';
import {
  juicefsTransportClosurePayload,
  juicefsTransportClosureStatusPayload,
  validateJuicefsTransportClosureReceipt,
  validateJuicefsTransportClosureStatusEnvelope,
} from './juicefsTransportClosure';

const hashA = 'a'.repeat(64), hashB = 'b'.repeat(64), hashC = 'c'.repeat(64);
const hostRoot = process.env.PT_CLOSURE_HOST_ROOT ?? resolve(import.meta.dir, '../../..');
const hostAgent = join(hostRoot, 'hosts/host-agent');
const closure: any = {
  id: 'closure_1', fleetDigest: hashB, closureProofDigest: hashC,
  namespaceFingerprint: hashA, filesystemUuid: '123e4567-e89b-12d3-a456-426614174000', incidentId: 'incident_1',
  sourceHostId: 'source_1', leaseId: 'lease_1', previousRootGeneration: '1', rootGeneration: '2', agentGeneration: '3',
  attemptHistory: [],
};

function goArtifacts() {
  // A Linux runner can emit this exact artifact for macOS development. The
  // artifact is produced by TestJuiceFSTransportClosureWireContract above,
  // never a hand-maintained lookalike fixture.
  if (process.env.PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_ARTIFACT) {
    return JSON.parse(process.env.PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_ARTIFACT);
  }
  const dir = mkdtempSync(join(tmpdir(), 'platinum-closure-wire-'));
  try {
    const mountRoot = join(dir, 'mount');
    const bootstrap = Bun.spawnSync(['go', 'test', './cmd/host-agent', '-run', '^TestJuiceFSTransportClosureWireContract$', '-count=1'], {
      cwd: hostAgent,
      env: { ...process.env, PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_BOOTSTRAP_DIR: dir, PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_MOUNT_ROOT: mountRoot },
    });
    expect(bootstrap.exitCode, new TextDecoder().decode(bootstrap.stderr)).toBe(0);
    const bootstrapIdentity = JSON.parse(readFileSync(join(dir, 'go-closure-bootstrap.json'), 'utf8'));
    const configured = { ...closure, namespaceFingerprint: bootstrapIdentity.namespaceFingerprint, filesystemUuid: bootstrapIdentity.filesystemUuid, closureProofDigest: null };
    const releaseConfigured = { ...configured, closureProofDigest: hashC };
    const payload = juicefsTransportClosurePayload(configured, 'host_2', 'prove');
    const result = Bun.spawnSync(['go', 'test', './cmd/host-agent', '-run', '^TestJuiceFSTransportClosureWireContract$', '-count=1'], {
      cwd: hostAgent,
      env: { ...process.env, PT_JUICEFS_TRANSPORT_CLOSURE_PAYLOAD: JSON.stringify(payload), PT_JUICEFS_TRANSPORT_CLOSURE_STATUS_PAYLOAD: JSON.stringify(juicefsTransportClosureStatusPayload(configured, 'host_2', 'prove')), PT_JUICEFS_TRANSPORT_CLOSURE_RELEASE_STATUS_PAYLOAD: JSON.stringify(juicefsTransportClosureStatusPayload(releaseConfigured, 'host_2', 'release')), PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_MOUNT_ROOT: mountRoot, PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_DIR: dir },
    });
    expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    return { artifact: JSON.parse(readFileSync(join(dir, 'go-closure-wire.json'), 'utf8')), closure: configured, releaseClosure: releaseConfigured };
  } finally {
    // The caller has already parsed the artifact synchronously before cleanup.
    // (No service state or credentials are ever written.)
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(!GO_WIRE_EMITTER_AVAILABLE)('Go and CP closure wire contract rejects drift in both directions', () => {
  const { artifact, closure: configured, releaseClosure } = goArtifacts();

  // Go's actual closure heartbeat serializer is parsed by the exact strict
  // heartbeat schema that production uses. A second peer may have a different
  // local mount generation: it is per-host evidence, not fleet identity.
  const heartbeat = parseHostHeartbeatBody(artifact.heartbeat);
  expect(heartbeat.juicefsTransportClosureV).toBe(1);
  expect(heartbeat.juicefsTransportClosure).toMatchObject({
    closureId: configured.id, sourceRootGeneration: '2', filesystemUuid: configured.filesystemUuid, activeFence: true,
  });
  const peer = structuredClone(artifact.heartbeat);
  peer.juicefsTransportClosure.localMountGeneration = '43';
  expect(parseHostHeartbeatBody(peer).juicefsTransportClosure?.localMountGeneration).toBe('43');
  const extra = structuredClone(artifact.heartbeat);
  extra.juicefsTransportClosure.unrecognizedCarrierKey = true;
  expect(() => parseHostHeartbeatBody(extra)).toThrow();

  // Every value comes from addJuiceFSVolumeCapability in the Go artifact.
  // A disabled carrier, invalid deployment environment, or invalid local
  // carrier retracts only this capability; it must not make an ordinary host
  // heartbeat unparsable.
  for (const [name, raw] of Object.entries(artifact.capabilities as Record<string, any>)) {
    const parsed = parseHostHeartbeatBody(raw);
    if (['disabled', 'invalidEnvironment', 'invalid'].includes(name)) {
      expect(parsed.juicefsTransportClosureV).toBe(0);
      expect(parsed.juicefsTransportClosure).toBeNull();
      continue;
    }
    expect(parsed.juicefsTransportClosureV).toBe(1);
    const expectedState: 'proved' | 'released' | null = name === 'inactive' ? null : name === 'proved' ? 'proved' : 'released';
    expect(parsed.juicefsTransportClosure?.state ?? null).toBe(expectedState);
    if (name === 'inactive') expect(parsed.juicefsTransportClosure?.activeFence).toBe(false);
  }

  // Go's receipt is checked by the same validator that reconciles completed
  // host commands. Aggregate closure proof and per-host proof must remain
  // distinct, while the release form requires both fences to be false.
  expect(validateJuicefsTransportClosureReceipt(configured, 'host_2', artifact.receipt, 'proved')).not.toBeNull();
  expect(artifact.receipt.closureProofDigest).toMatch(/^[0-9a-f]{64}$/);
  expect(artifact.receipt.perHostProofDigest).toMatch(/^[0-9a-f]{64}$/);
  // The status-retry producer above is deliberately pre-aggregate. Bind a
  // separate frozen expectation for this receipt's aggregate-negative check.
  const frozenClosure = { ...configured, closureProofDigest: artifact.receipt.closureProofDigest };
  expect(validateJuicefsTransportClosureReceipt(frozenClosure, 'host_2', artifact.receipt, 'proved')).not.toBeNull();
  const aggregateMismatch = structuredClone(artifact.receipt);
  aggregateMismatch.closureProofDigest = hashB;
  expect(validateJuicefsTransportClosureReceipt(frozenClosure, 'host_2', aggregateMismatch, 'proved')).toBeNull();
  for (const key of ['namespaceFingerprint', 'recoveryLeaseId'] as const) {
    const missing = structuredClone(artifact.receipt); delete missing[key];
    expect(validateJuicefsTransportClosureReceipt(configured, 'host_2', missing, 'proved')).toBeNull();
  }
  expect(validateJuicefsTransportClosureStatusEnvelope(configured, 'host_2', artifact.status, 'prove')).not.toBeNull();
  expect(validateJuicefsTransportClosureStatusEnvelope(configured, 'host_2', artifact.startedStatus, 'prove')).not.toBeNull();
  expect(validateJuicefsTransportClosureStatusEnvelope(releaseClosure, 'host_2', artifact.releaseStatus, 'release')).not.toBeNull();
  const wrongEnvelope = structuredClone(artifact.status); wrongEnvelope.state = 'done';
  expect(validateJuicefsTransportClosureStatusEnvelope(configured, 'host_2', wrongEnvelope, 'prove')).toBeNull();
  const released = structuredClone(artifact.receipt);
  released.state = 'released'; released.activeFence = false; released.durableGlobalAdmissionFence = false;
  expect(validateJuicefsTransportClosureReceipt(configured, 'host_2', released, 'released')).not.toBeNull();
  released.activeFence = true;
  expect(validateJuicefsTransportClosureReceipt(configured, 'host_2', released, 'released')).toBeNull();

  // The Go source-ACK parser/result keeps the supplementary closure tuple
  // when the historical manifest is explicitly false.
  expect(artifact.sourceAck).toMatchObject({ rootTransportRecoveryManifestComplete: false, closureId: configured.id, fleetDigest: configured.fleetDigest, closureProofDigest: artifact.receipt.closureProofDigest, acknowledged: true });
}, 120_000);

test.skipIf(!GO_WIRE_EMITTER_AVAILABLE)('real CP payload is rejected by Go when a colon leaks into a closure ID', () => {
  const invalid = { ...juicefsTransportClosurePayload(closure, 'host_2', 'prove'), closureId: 'closure:colon' };
  const dir = mkdtempSync(join(tmpdir(), 'platinum-closure-colon-'));
  try {
    const result = Bun.spawnSync(['go', 'test', './cmd/host-agent', '-run', '^TestJuiceFSTransportClosureWireContract$', '-count=1'], {
      cwd: hostAgent,
      env: { ...process.env, PT_JUICEFS_TRANSPORT_CLOSURE_PAYLOAD: JSON.stringify(invalid), PT_JUICEFS_TRANSPORT_CLOSURE_WIRE_REJECTION_DIR: dir },
    });
    expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'go-closure-rejection.json'), 'utf8'))).toEqual({
      outcome: 'invalid_identity', closureId: 'closure:colon', error: 'invalid JuiceFS transport closure identity',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
