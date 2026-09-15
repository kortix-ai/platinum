// Fence for the one property the wedge investigation found to be IMPOSSIBLE by
// construction: an attachment that failed could not be seen.
//
// The defect was a JuiceFS volume whose mount hung after every stop/start. What
// made it a silent failure rather than a loud one was three separate facts,
// none of them about virtio-fs:
//
//   1. a plain sandbox.start does no control-plane attachment work for this
//      driver, so the row read `attached` whatever happened to the transport;
//   2. every existing writer of state `failed` also stamped detached_at, and the
//      sandbox manifest filters detached_at IS NULL — so `failed` was invisible
//      by construction;
//   3. GET /v1/sandboxes/:id emitted no per-attachment state or error, and the
//      dashboard rendered neither.
//
// This file is what stops each of those three coming back.
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HOSTS_TS     = readFileSync(join(import.meta.dir, 'hosts.ts'), 'utf8');
const SANDBOXES_TS = readFileSync(join(import.meta.dir, 'sandboxes.ts'), 'utf8');
const VOLUMES_TS   = readFileSync(join(import.meta.dir, 'volumes.ts'), 'utf8');
const EVENTS_TS    = readFileSync(join(import.meta.dir, '../hostEvents.ts'), 'utf8');
const REGISTRY_TS  = readFileSync(join(import.meta.dir, '../openapi/registry.ts'), 'utf8');
const SDK_TS       = readFileSync(join(import.meta.dir, '../../../../packages/sdk-ts/src/generated/schema.d.ts'), 'utf8');
const SDK_PY       = readFileSync(join(import.meta.dir, '../../../../packages/sdk-py/platinum/_generated/models.py'), 'utf8');
const DASHBOARD    = readFileSync(join(import.meta.dir, '../../../web/app/dashboard/page.tsx'), 'utf8');
const MAIN_GO      = readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/main.go'), 'utf8');
const JUICEFS_GO   = readFileSync(join(import.meta.dir, '../../../../hosts/host-agent/cmd/host-agent/juicefs_volumes.go'), 'utf8');

/** The block inside the completion transaction that applies the host's report. */
function attachmentReportBlock(): string {
  const i = HOSTS_TS.indexOf('for (const report of body.sandboxStateUpdate?.volumeAttachments ?? [])');
  expect(i, 'hosts.ts no longer applies per-attachment reports from a state update').toBeGreaterThan(-1);
  return HOSTS_TS.slice(i, i + 1400);
}

describe('the host can say an attachment failed, and the control plane believes it', () => {
  test('the state update carries per-attachment truth, fenced to the attach epoch', () => {
    const schema = HOSTS_TS.slice(HOSTS_TS.indexOf('sandboxStateUpdate: z.object({'), HOSTS_TS.indexOf('// The absence protocol has a stricter envelope'));
    expect(schema).toContain('volumeAttachments: z.array(');
    expect(schema).toContain('attachEpoch: z.number().int().positive()');
    // Only these two. `pending` and `detaching` are owned by the dispatcher and
    // the reconciler under their own fences; a start completion that could write
    // them would be able to resurrect or stomp a newer attach session.
    expect(schema).toContain(`state: z.enum(['attached', 'failed'])`);
  });

  test('the host reports both directions, so a repaired attachment stops reading failed', () => {
    expect(JUICEFS_GO).toContain('func juicefsAttachmentStateReports(');
    // Bound the slice by the NEXT COMMAND, not by a character count. The branch
    // is prose as much as code -- the memory-image reasoning alone runs to a
    // couple of dozen lines -- so a fixed window measures comment length rather
    // than behaviour, and went red twice for edits that added neither a call
    // nor a path. What must hold is that both reports live in this command.
    const start = MAIN_GO.slice(MAIN_GO.indexOf('recoverJuiceFSVolumesForSandbox(p.SandboxID); recoveryErr != nil'));
    const branch = start.slice(0, start.indexOf('\n\tcase "'));
    expect(branch.length, 'the sandbox.start command no longer ends at a following case').toBeGreaterThan(0);
    const reports = branch.match(/juicefsAttachmentStateReports\(/g) ?? [];
    expect(reports.length, 'the start must report failures AND reaffirm successes, or a row stays failed under a working mount').toBe(2);
    // And each in its own direction: `true` on the failure path, `false` on the
    // success path. Two calls on the same side would satisfy a bare count.
    expect(branch).toContain('juicefsAttachmentStateReports(p.SandboxID, true)');
    expect(branch).toContain('juicefsAttachmentStateReports(p.SandboxID, false)');
  });

  test('a failed attachment is NOT stamped detached_at', () => {
    const block = attachmentReportBlock();
    expect(block).toContain(`state: report.state`);
    // The whole point. detached_at is what drops a row out of
    // currentVolumeAttachmentManifest, and a row that is not in the manifest is
    // a failure nobody can see.
    expect(block, 'stamping detached_at here would make `failed` invisible again — the exact bug this fixes')
      .not.toContain('detachedAt: new Date()');
    expect(block).toContain('isNull(volumeAttachments.detachedAt)');
    expect(block).toContain('eq(volumeAttachments.attachEpoch, report.attachEpoch)');
    expect(block).toContain('eq(volumeAttachments.hostId, hostId)');
    expect(block).toContain(`inArray(volumeAttachments.state, ['attached', 'failed'])`);
  });
});

describe('a tenant can see it', () => {
  test('GET /v1/sandboxes/:id emits per-attachment state and error', () => {
    const i = SANDBOXES_TS.indexOf('volume_attachments: volumeAttachments.map((attachment) => ({');
    expect(i, 'the single-sandbox GET no longer projects its attachments').toBeGreaterThan(-1);
    const projection = SANDBOXES_TS.slice(i, i + 500);
    expect(projection).toContain('state: attachment.state');
    expect(projection).toContain('error: attachment.error');
  });

  test('the manifest query actually selects them', () => {
    const i = SANDBOXES_TS.indexOf('async function currentVolumeAttachmentManifest(');
    const body = SANDBOXES_TS.slice(i, i + 2600);
    expect(body).toContain('state: volumeAttachments.state');
    expect(body).toContain('error: volumeAttachments.error');
  });

  test('the published schema declares them, in both SDKs', () => {
    // SandboxVolumeAttachment is additionalProperties:false, so emitting a
    // field the schema does not declare is a contract break, not an extra.
    const i = REGISTRY_TS.indexOf('SandboxVolumeAttachment: {');
    const schema = REGISTRY_TS.slice(i, i + 1400);
    expect(schema).toContain(`state: { type: 'string'`);
    expect(schema).toContain(`error: { type: 'string', nullable: true`);
    expect(SDK_TS.slice(SDK_TS.indexOf('SandboxVolumeAttachment: {'), SDK_TS.indexOf('SandboxVolumeAttachment: {') + 1200)).toContain('state?:');
    // The enum class names in the Python models are positional (State2, State3,
    // ...) and renumber whenever a neighbouring schema changes, so assert the
    // fields rather than the generated enum's name.
    const pyModel = SDK_PY.slice(SDK_PY.indexOf('class SandboxVolumeAttachment'), SDK_PY.indexOf('class SandboxVolumeAttachment') + 1200);
    expect(pyModel).toMatch(/\n {4}state: \w+ \| None = Field\(/);
    expect(pyModel).toContain('error: str | None = Field(');
  });

  test('the dashboard renders the failure instead of a row that looks healthy', () => {
    expect(DASHBOARD).toContain(`attachment.state === 'failed'`);
    expect(DASHBOARD).toContain('failed && attachment.error');
  });

  test('a failed attachment can still be detached, or its mount path is held for ever', () => {
    const i = VOLUMES_TS.indexOf(`eq(volumeAttachments.driver, 'juicefs'), isNull(volumeAttachments.detachedAt))).limit(1).for('update')`);
    expect(i, 'the JuiceFS detach admission moved').toBeGreaterThan(-1);
    const admission = VOLUMES_TS.slice(i, i + 3200);
    expect(admission).toContain(`a.state !== 'attached' && a.state !== 'failed'`);
    expect(admission).toContain(`inArray(volumeAttachments.state, ['attached', 'failed'])`);
  });
});

describe('an operator can see it', () => {
  test('the two JuiceFS causes have their own event kinds and severities', () => {
    expect(EVENTS_TS).toContain(`| 'juicefs_memory_image_discarded'`);
    expect(EVENTS_TS).toContain(`| 'juicefs_transport_poisoned'`);
    const i = HOSTS_TS.indexOf('const JUICEFS_CAUSES');
    expect(i, 'the cause→kind mapping is gone').toBeGreaterThan(-1);
    const map = HOSTS_TS.slice(i, i + 2200);
    for (const cause of ['juicefs-device-unplug-unproven', 'juicefs-guest-no-verdict', 'juicefs-transport-poisoned']) {
      expect(map, `cause ${cause} is not mapped`).toContain(`'${cause}'`);
    }
    // A discarded memory image is a warn; a volume that could not be republished
    // at all is an error. Collapsing them would put a routine degrade on the same
    // line as a tenant losing a volume.
    expect(map).toContain(`severity: 'warn'`);
    expect(map).toContain(`severity: 'error'`);
    expect(map, 'a JuiceFS cause must never be recorded as prefault_ram_discarded — that kind means the hypervisor, not the storage transport')
      .not.toContain(`kind: 'prefault_ram_discarded'`);
  });

  test('the JuiceFS branch never falls through to the prefault event', () => {
    const i = HOSTS_TS.indexOf('if (juicefs) {');
    expect(i).toBeGreaterThan(-1);
    const branch = HOSTS_TS.slice(i, i + 500);
    expect(branch).toContain('recordHostEvent({');
    expect(branch).toContain('return c.json({ ok: true, recorded: true });');
  });
});
