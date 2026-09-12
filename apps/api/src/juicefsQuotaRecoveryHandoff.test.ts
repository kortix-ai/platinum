import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const handoff = readFileSync(new URL('./juicefsQuotaRecoveryHandoff.ts', import.meta.url), 'utf8');
const recovery = readFileSync(new URL('./juicefsQuotaRecovery.ts', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../drizzle/migrations/0088_juicefs_recovery_handoffs.sql', import.meta.url), 'utf8');
const admin = readFileSync(new URL('./api/juicefsRecoveryAdmin.ts', import.meta.url), 'utf8');

test('handoff admission serializes on the filesystem epoch before inspecting an adopted old child', () => {
  const record = recovery.slice(recovery.indexOf('export async function recordJuicefsQuotaRecoverySignals'), recovery.indexOf('export async function recordJuicefsRootRecoverySignals'));
  expect(record.indexOf("for('update')")).toBeGreaterThan(-1);
  expect(record.indexOf("for('update')")).toBeLessThan(record.indexOf('isSupersededAdoptedQuotaSignal'));
  const stale = handoff.slice(handoff.indexOf('export async function isSupersededAdoptedQuotaSignal'), handoff.indexOf('function assertEpoch'));
  expect(stale).not.toContain(".for('share')");
  expect(stale).not.toContain(".for('update')");
});

test('old child suppression is bounded to an adopted journal and exact old authority', () => {
  const stale = handoff.slice(handoff.indexOf('export async function isSupersededAdoptedQuotaSignal'), handoff.indexOf('function assertEpoch'));
  for (const field of ['state, \'adopted\'', 'successorOperationId', 'previousSourceHostId', 'previousIncidentId',
    'previousRootGeneration', 'rootGeneration', 'agentGeneration', 'quotaBytes', 'inodeQuota']) expect(stale).toContain(field);
  expect(recovery).toContain('root envelopes: those remain a fresh global safety signal');
});

test('duplicate/manual handoff admission compares the complete next root identity', () => {
  const admission = handoff.slice(handoff.indexOf('export async function requestJuicefsQuotaRecoveryHandoff'), handoff.indexOf('function handoffPayload'));
  expect(admission).toContain('assertJournalEpoch(identity, epoch, input)');
  for (const field of ['nextPreviousRootGeneration', 'nextRootGeneration', 'nextAgentGeneration']) expect(handoff).toContain(field);
  expect(admission).toContain("if (existing.state === 'adopted') return");
});

test('all enrolled hosts must advertise handoff v1 and return the exact retirement proof', () => {
  const fleet = handoff.slice(handoff.indexOf('async function fleet'), handoff.indexOf('async function lockRoot'));
  expect(fleet).toContain('juicefsQuotaHandoffV !== 1');
  const receipt = handoff.slice(handoff.indexOf('function verifiedHandoffResult'), handoff.indexOf('async function enqueueStatus'));
  for (const field of ['previousLeaseRetired === true', 'noWriters === true', 'handoffComplete === true']) expect(receipt).toContain(field);
  expect(handoff).toContain('attachmentManifestDigest');
});

test('old recovery stages cannot be replaced by a new lease after any repair command was issued', () => {
  const stages = handoff.slice(handoff.indexOf('async function assertNoQuotaStages'), handoff.indexOf('async function fleet'));
  for (const stage of ['volume.juicefs_root_recovery_conservative_init', 'volume.juicefs_quota_repair', 'volume.juicefs_quota_repair_ack']) expect(handoff).toContain(stage);
  expect(stages).toContain('juicefs_handoff_quota_stage_already_issued');
});

test('journal authority and drain proofs are immutable in the database', () => {
  expect(migration).toContain('CREATE UNIQUE INDEX juicefs_recovery_handoffs_previous_uq');
  expect(migration).toContain('CREATE TRIGGER juicefs_recovery_handoff_immutable');
  expect(migration).toContain('JuiceFS recovery handoff authority is immutable');
});

test('operator route requires exact prior operation plus current recovery tuple', () => {
  expect(admin).toContain(".post('/juicefs/filesystem-recovery/volumes/:id/handoff'");
  expect(admin).toContain('previous_operation_id: identity');
  expect(admin).toContain('incident_id: identity');
  expect(admin).toContain('source_host_id: identity');
  expect(admin).toContain('lease_id: identity');
});

test('only non-deleted inactive guests preserve pending desired attachments', () => {
	const deleted = readFileSync(new URL('./juicefsRecoveryDeletedGuest.ts', import.meta.url), 'utf8');
	expect(deleted).toContain("inArray(sandboxes.state, ['stopped', 'failed-start'])");
	expect(deleted).toContain("const terminalDeletedGuest = !!guest");
	expect(deleted).toContain("state: terminalDeletedGuest ? 'detached' : 'pending'");
	expect(deleted).toContain("detachedAt: terminalDeletedGuest ? now : null");
});
