import { createHash } from 'node:crypto';
import { bindJuicefsGitQuotaDeclarations } from './juicefsGitRecoveryDeclarations';
import { bindJuicefsQuotaDeclarations } from './juicefsRecoveryDeclarations';
import { bindJuicefsRootTransportDeclarations } from './juicefsRootTransportRecoveryDeclarations';

/** The Go producer's historical-record ceiling.  CP never accepts a larger
 * response, even when the HTTP layer has a more generous general body cap. */
export const JUICEFS_RECOVERY_ABSENCE_MAX_RECEIPT_BYTES = 1 << 20;
/** A response cannot contain more inventory lines than the bounded journal
 * discovery policy can retain. */
export const JUICEFS_RECOVERY_ABSENCE_MAX_INVENTORY_ENTRIES = 4096;
export const JUICEFS_RECOVERY_ABSENCE_MAX_INVENTORY_ENTRY_BYTES = 1024;
export const JUICEFS_RECOVERY_ABSENCE_MAX_DIAGNOSTICS = 32;
export const JUICEFS_RECOVERY_ABSENCE_MAX_DIAGNOSTIC_BYTES = 128;
export const JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS = 1024;
export const JUICEFS_RECOVERY_ABSENCE_MAX_CANONICAL_DEPTH = 64;
export const JUICEFS_RECOVERY_ABSENCE_MAX_CANONICAL_NODES = 32768;

export const JUICEFS_RECOVERY_ABSENCE_COMMAND_OP = 'volume.juicefs_recovery_absence';
const COMMAND_OP = JUICEFS_RECOVERY_ABSENCE_COMMAND_OP;
const HASH = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
const KNOWN_INVENTORY_KINDS = [
  'attachments', 'checkpoint_barriers', 'runtime_checkpoints', 'runtime_aborts',
  'quota_recovery', 'git_recovery', 'git_writers', 'root_recovery', 'operations', 'incidents',
] as const;
const UNSUPPORTED_RESIDUAL_KINDS = [
  'attachments', 'checkpoint_barriers', 'runtime_checkpoints', 'runtime_aborts',
  'git_writers', 'operations', 'incidents',
] as const;

export type JuicefsRecoveryAbsenceRequest = {
  action: 'prove';
  operationId: string;
  attempt: string;
  roundId: string;
  fleetDigest: string;
  participantDigest: string;
  obligationDigest: string;
  frozenAggregateDigest?: '';
  globalIncidentId: string;
  localIncidentId: string;
  sourceHostId: string;
  recoveryLeaseId: string;
  executingHostId: string;
  previousRootGeneration: string;
  rootGeneration: string;
  agentGeneration: string;
  namespaceFingerprint: string;
  filesystemUuid: string;
};

export type JuicefsRecoveryAbsenceAuthenticatedDestination = {
  hostId: string;
  operationId: string;
  commandOp: string;
};

export type JuicefsRecoveryAbsenceReceipt = {
  kind: 'juicefs_recovery_absence';
  state: 'proved';
  operationId: string;
  attempt: string;
  roundId: string;
  fleetDigest: string;
  participantDigest: string;
  obligationDigest: string;
  /** Go includes this key on every public receipt; prove emits the empty value. */
  frozenAggregateDigest: '';
  globalIncidentId: string;
  localIncidentId: string;
  sourceHostId: string;
  recoveryLeaseId: string;
  executingHostId: string;
  previousRootGeneration: string;
  rootGeneration: string;
  agentGeneration: string;
  namespaceFingerprint: string;
  filesystemUuid: string;
  bootId: string;
  currentAgentGeneration: string;
  currentRootGeneration: string;
  currentClientGeneration: string;
  inventoryDigest: string;
  inventoryCounts: Record<string, number>;
  inventoryEntries: string[];
  checkpointDeclarationSchemaVersion: 1;
  checkpointDeclarations: unknown[];
  perHostProofDigest: string;
  activeFence: true;
  quotaDeclarationSchemaVersion?: 1;
  quotaDeclarations?: unknown[];
  gitQuotaDeclarationSchemaVersion?: 1;
  gitQuotaDeclarations?: unknown[];
  rootTransportDeclarationSchemaVersion?: 1;
  rootTransportDeclarations?: unknown[];
};

export type JuicefsRecoveryAbsenceEvidenceOptions = {
  expectedRequest: JuicefsRecoveryAbsenceRequest;
  authenticatedDestination: JuicefsRecoveryAbsenceAuthenticatedDestination;
  quotaObligations?: unknown;
  gitQuotaObligations?: unknown;
  rootTransportObligations?: unknown;
};

export type JuicefsRecoveryAbsenceEvidence = {
  accepted: boolean;
  envelopeValid: boolean;
  semanticAccepted: boolean;
  responseHash: string | null;
  receipt: JuicefsRecoveryAbsenceReceipt | null;
  claimedInventoryDigest: string | null;
  claimedPerHostProofDigest: string | null;
  computedInventoryDigest: string | null;
  computedPerHostProofDigest: string | null;
  proofParts: string[] | null;
  inventoryCounts: Record<string, number>;
  inventoryEntries: string[];
  missing: string[];
  conflicts: string[];
  unsupported: string[];
  unsupportedResidualKinds: readonly string[];
  diagnostics: string[];
  overflowed: boolean;
  completeRecoveryCoverage: false;
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value);
const isHash = (value: unknown): value is string => typeof value === 'string' && HASH.test(value);
const utf8Bytes = (value: string): number => new TextEncoder().encode(value).byteLength;

function sortedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
}

type CanonicalResult = { encoded: string | null; overflowed: boolean };

function canonical(value: unknown): CanonicalResult {
  const seen = new Set<object>();
  let nodes = 0;
  let bytes = 0;
  const chunks: string[] = [];
  const append = (chunk: string): void => {
    const size = utf8Bytes(chunk);
    if (bytes + size > JUICEFS_RECOVERY_ABSENCE_MAX_RECEIPT_BYTES) throw new Error('canonical-byte-overflow');
    bytes += size;
    chunks.push(chunk);
  };
  const appendJsonString = (value: string): void => {
    // Check UTF-16 code units before JSON.stringify can allocate an escaped
    // copy of a hostile scalar/key. UTF-8 accounting below remains the exact
    // final ceiling check.
    if (value.length > JUICEFS_RECOVERY_ABSENCE_MAX_RECEIPT_BYTES - bytes) throw new Error('canonical-byte-overflow');
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error('unsupported-json-value');
    append(encoded);
  };
  // Encode into bounded chunks so a hostile nested value cannot first build a
  // multi-megabyte canonical string and only then discover the body ceiling.
  // The append below enforces the byte budget before the result is exposed.
  const encodeBounded = (v: unknown, depth: number): void => {
    if (++nodes > JUICEFS_RECOVERY_ABSENCE_MAX_CANONICAL_NODES) throw new Error('canonical-node-overflow');
    if (depth > JUICEFS_RECOVERY_ABSENCE_MAX_CANONICAL_DEPTH) throw new Error('canonical-depth-overflow');
    if (v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new Error('unsupported-json-value');
      if (typeof v === 'string') appendJsonString(v);
      else {
        const encoded = JSON.stringify(v);
        if (encoded === undefined) throw new Error('unsupported-json-value');
        append(encoded);
      }
      return;
    }
    if (Array.isArray(v)) {
      if (v.length > JUICEFS_RECOVERY_ABSENCE_MAX_CANONICAL_NODES) throw new Error('canonical-node-overflow');
      if (seen.has(v)) throw new Error('cyclic-json-value');
      seen.add(v); append('[');
      for (let index = 0; index < v.length; index++) {
        if (index > 0) append(',');
        encodeBounded(v[index], depth + 1);
      }
      append(']'); seen.delete(v); return;
    }
    if (!isRecord(v) || seen.has(v)) throw new Error('unsupported-json-value');
    const keys = Object.keys(v);
    if (keys.length > JUICEFS_RECOVERY_ABSENCE_MAX_CANONICAL_NODES) throw new Error('canonical-node-overflow');
    seen.add(v); append('{');
    keys.sort((a, b) => a < b ? -1 : a > b ? 1 : 0).forEach((key, index) => {
      if (index > 0) append(',');
      appendJsonString(key); append(':'); encodeBounded(v[key], depth + 1);
    });
    append('}'); seen.delete(v);
  };
  try { encodeBounded(value, 0); return { encoded: chunks.join(''), overflowed: false }; }
  catch (error) { return { encoded: null, overflowed: error instanceof Error && error.message.includes('overflow') }; }
}

function baseResult(hash: string | null, overflowed = false): JuicefsRecoveryAbsenceEvidence {
  return {
    accepted: false, envelopeValid: false, semanticAccepted: false, responseHash: hash, receipt: null,
    claimedInventoryDigest: null, claimedPerHostProofDigest: null,
    computedInventoryDigest: null, computedPerHostProofDigest: null, proofParts: null,
    inventoryCounts: {}, inventoryEntries: [], missing: [], conflicts: [], unsupported: [],
    unsupportedResidualKinds: [...UNSUPPORTED_RESIDUAL_KINDS], diagnostics: [], overflowed, completeRecoveryCoverage: false,
  };
}

function addDiagnostic(result: JuicefsRecoveryAbsenceEvidence, code: string): void {
  if (!result.diagnostics.includes(code) && result.diagnostics.length < JUICEFS_RECOVERY_ABSENCE_MAX_DIAGNOSTICS
    && utf8Bytes(code) <= JUICEFS_RECOVERY_ABSENCE_MAX_DIAGNOSTIC_BYTES) result.diagnostics.push(code);
}

function sameKeys(actual: Record<string, unknown>, expected: readonly string[]): string | null {
  const allowed = new Set(expected);
  for (const key of Object.keys(actual)) if (!allowed.has(key)) return key;
  return null;
}

function validRequest(request: unknown): request is JuicefsRecoveryAbsenceRequest {
  if (!isRecord(request) || request.action !== 'prove'
    || (request.frozenAggregateDigest !== undefined && request.frozenAggregateDigest !== '')) return false;
  const fields = [
    'operationId', 'attempt', 'roundId', 'fleetDigest', 'participantDigest', 'obligationDigest',
    'globalIncidentId', 'localIncidentId', 'sourceHostId', 'recoveryLeaseId', 'executingHostId',
    'previousRootGeneration', 'rootGeneration', 'agentGeneration', 'namespaceFingerprint', 'filesystemUuid',
  ] as const;
  return fields.every(field => isId(request[field]));
}

const BASE_RECEIPT_KEYS = [
  'kind', 'state', 'operationId', 'attempt', 'roundId', 'fleetDigest', 'participantDigest', 'obligationDigest',
  'globalIncidentId', 'localIncidentId', 'sourceHostId', 'recoveryLeaseId', 'executingHostId',
  'previousRootGeneration', 'rootGeneration', 'agentGeneration', 'namespaceFingerprint', 'filesystemUuid',
  'bootId', 'currentAgentGeneration', 'currentRootGeneration', 'currentClientGeneration',
  'inventoryDigest', 'inventoryCounts', 'inventoryEntries', 'checkpointDeclarationSchemaVersion',
  'checkpointDeclarations', 'perHostProofDigest', 'activeFence',
  'frozenAggregateDigest',
] as const;
const OPTIONAL_RECEIPT_KEYS = [
  'quotaDeclarationSchemaVersion', 'quotaDeclarations',
  'gitQuotaDeclarationSchemaVersion', 'gitQuotaDeclarations',
  'rootTransportDeclarationSchemaVersion', 'rootTransportDeclarations',
] as const;

const CHECKPOINT_KEYS = ['protocol', 'checkpointLeaseId', 'volumeId', 'organizationId', 'namespaceFingerprint', 'volumeGeneration', 'rootGeneration', 'clientGeneration', 'localIdentityDigest', 'members', 'clone', 'published', 'abort'] as const;
const MEMBER_KEYS = ['attachmentId', 'quiesceOperationId'] as const;
const CLONE_KEYS = ['snapshotId', 'operationId', 'sourceGeneration', 'completedAt', 'result'] as const;
const PUBLISHED_KEYS = ['snapshotId', 'operationId', 'sourceGeneration', 'completedAt', 'result'] as const;
const ABORT_KEYS = ['previousClientGeneration', 'clientGeneration', 'checkpointLeaseId', 'filesystemUuid', 'recoveryOperationId', 'recoveryIncidentId', 'recoveryLeaseId', 'recoveryProofDigest'] as const;
const SUMMARY_KEYS = ['bytes', 'directories', 'files'] as const;
const QUOTA_KEYS = ['version', 'volumeId', 'organizationId', 'namespaceFingerprint', 'volumeGeneration', 'quotaBytes', 'inodeQuota', 'incidentId', 'quotaRepairLeaseId', 'agentGeneration', 'previousRootGeneration', 'rootGeneration', 'operationId', 'ackOperationId', 'state', 'logicalBytes', 'logicalInodes', 'sourceFingerprint'] as const;
const GIT_KEYS = ['version', 'projectId', 'organizationId', 'namespaceFingerprint', 'projectQuotaBytes', 'projectInodeQuota', 'incidentId', 'quotaRepairLeaseId', 'agentGeneration', 'previousRootGeneration', 'rootGeneration', 'operationId', 'ackOperationId', 'state', 'logicalBytes', 'logicalInodes', 'sourceFingerprint'] as const;
const ROOT_KEYS = ['version', 'attachmentId', 'volumeId', 'organizationId', 'namespaceFingerprint', 'volumeGeneration', 'incidentId', 'agentGeneration', 'previousRootGeneration', 'rootGeneration', 'attachEpoch', 'ackOperationId', 'newAttachEpoch', 'state', 'sourceFingerprint'] as const;

type FieldCheck = (value: unknown) => boolean;
const stringFields = (...fields: string[]): Record<string, FieldCheck> => Object.fromEntries(fields.map(field => [field, (value: unknown) => typeof value === 'string'])) as Record<string, FieldCheck>;
const integerField: FieldCheck = value => typeof value === 'number' && Number.isSafeInteger(value);
const booleanField: FieldCheck = value => typeof value === 'boolean';
const timestampField: FieldCheck = value => typeof value === 'string' && !Number.isNaN(Date.parse(value));

function validateNestedObject(result: JuicefsRecoveryAbsenceEvidence, value: unknown, keys: readonly string[], code: string, required: readonly string[] = keys, fields: Record<string, FieldCheck> = {}, nested: readonly string[] = []): boolean {
  if (!isRecord(value) || sameKeys(value, keys) !== null || required.some(key => !Object.prototype.hasOwnProperty.call(value, key))
    || Object.keys(value).some(key => fields[key] === undefined && !nested.includes(key))
    || Object.entries(fields).some(([key, check]) => value[key] !== undefined && !check(value[key]))) {
    addDiagnostic(result, code); return false;
  }
  return true;
}

function validateNestedArray(result: JuicefsRecoveryAbsenceEvidence, value: unknown, keys: readonly string[], code: string, fields: Record<string, FieldCheck> = {}): boolean {
  if (!Array.isArray(value) || value.length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) { addDiagnostic(result, code); if (Array.isArray(value) && value.length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) result.overflowed = true; return false; }
  return value.every(item => validateNestedObject(result, item, keys, code, keys, fields));
}

function validateCheckpointDeclarations(result: JuicefsRecoveryAbsenceEvidence, value: unknown): boolean {
  const checkpointRequired = CHECKPOINT_KEYS.filter(key => key !== 'clone' && key !== 'published' && key !== 'abort');
  if (!Array.isArray(value) || value.length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) {
    addDiagnostic(result, 'checkpoint_declaration_invalid');
    if (Array.isArray(value) && value.length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) result.overflowed = true;
    return false;
  }
  for (const item of value as unknown[]) {
    const declaration = item as Record<string, unknown>;
    if (!validateNestedObject(result, declaration, CHECKPOINT_KEYS, 'checkpoint_declaration_invalid', checkpointRequired, stringFields('protocol', 'checkpointLeaseId', 'volumeId', 'organizationId', 'namespaceFingerprint', 'volumeGeneration', 'rootGeneration', 'clientGeneration', 'localIdentityDigest'), ['members', 'clone', 'published', 'abort'])) return false;
    if (!validateNestedArray(result, declaration.members, MEMBER_KEYS, 'checkpoint_member_invalid', stringFields(...MEMBER_KEYS))) return false;
    if (!(declaration.members as unknown[]).every(member => validateNestedObject(result, member, MEMBER_KEYS, 'checkpoint_member_invalid', MEMBER_KEYS, stringFields(...MEMBER_KEYS)))) return false;
    for (const field of ['clone', 'published', 'abort'] as const) {
      if (declaration[field] === undefined || declaration[field] === null) continue;
      const keys = field === 'clone' ? CLONE_KEYS : field === 'published' ? PUBLISHED_KEYS : ABORT_KEYS;
      const leafFields = field === 'abort' ? stringFields(...ABORT_KEYS) : { ...stringFields('snapshotId', 'operationId'), sourceGeneration: integerField, completedAt: timestampField };
      if (!validateNestedObject(result, declaration[field], keys, `${field}_invalid`, keys, leafFields, field === 'clone' || field === 'published' ? ['result'] : [])) return false;
      if (field === 'clone' || field === 'published') {
        const resultValue = (declaration[field] as Record<string, unknown>).result;
        const resultKeys = field === 'clone' ? ['completed', 'sourcePath', 'destinationPath', 'sourceInode', 'destinationInode', 'sourceSummary', 'destinationSummary'] : ['completed', 'snapshotId', 'operationId', 'sourceGeneration', 'logicalBytes', 'inodes', 'finalInode', 'finalSummary', 'quotaBytes', 'inodeQuota'];
        const resultFields = field === 'clone'
          ? { completed: booleanField, ...stringFields('sourcePath', 'destinationPath'), sourceInode: integerField, destinationInode: integerField }
          : { completed: booleanField, ...stringFields('snapshotId', 'operationId'), sourceGeneration: integerField, logicalBytes: integerField, inodes: integerField, finalInode: integerField, quotaBytes: integerField, inodeQuota: integerField };
        if (!validateNestedObject(result, resultValue, resultKeys, `${field}_result_invalid`, resultKeys, resultFields, field === 'clone' ? ['sourceSummary', 'destinationSummary'] : ['finalSummary'])) return false;
        const summaries = field === 'clone' ? ['sourceSummary', 'destinationSummary'] : ['finalSummary'];
        for (const summary of summaries) if (!validateNestedObject(result, (resultValue as Record<string, unknown>)[summary], SUMMARY_KEYS, `${field}_summary_invalid`, SUMMARY_KEYS, { bytes: integerField, directories: integerField, files: integerField })) return false;
      }
    }
  }
  return true;
}

function validateInventory(result: JuicefsRecoveryAbsenceEvidence, receipt: Record<string, unknown>): boolean {
  const counts = receipt.inventoryCounts;
  const entries = receipt.inventoryEntries;
  if (!isRecord(counts) || !Array.isArray(entries)) {
    addDiagnostic(result, 'inventory_shape_invalid');
    return false;
  }
  if (entries.length > JUICEFS_RECOVERY_ABSENCE_MAX_INVENTORY_ENTRIES
    || Object.keys(counts).length > KNOWN_INVENTORY_KINDS.length) {
    result.overflowed = true;
    addDiagnostic(result, 'inventory_shape_invalid');
    return false;
  }
  const known = new Set<string>(KNOWN_INVENTORY_KINDS);
  const expectedCounts: Record<string, number> = {};
  for (const [kind, count] of Object.entries(counts)) {
    if (!known.has(kind) || typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0) {
      addDiagnostic(result, 'inventory_count_invalid');
      return false;
    }
    expectedCounts[kind] = count;
  }
  const seen = new Set<string>();
  const actualCounts: Record<string, number> = {};
  for (const entry of entries) {
    if (typeof entry !== 'string' || utf8Bytes(entry) > JUICEFS_RECOVERY_ABSENCE_MAX_INVENTORY_ENTRY_BYTES) {
      addDiagnostic(result, 'inventory_entry_invalid');
      return false;
    }
    const parts = entry.split('/');
    if (parts.length !== 3 || !known.has(parts[0]) || !parts[1].endsWith('.json') || parts[1].length <= 5 || !isHash(parts[2]) || entry.includes('\0')) {
      addDiagnostic(result, 'inventory_entry_invalid');
      return false;
    }
    const nameKey = `${parts[0]}\0${parts[1]}`;
    if (seen.has(nameKey)) {
      addDiagnostic(result, 'inventory_duplicate_entry');
      return false;
    }
    seen.add(nameKey);
    actualCounts[parts[0]] = (actualCounts[parts[0]] ?? 0) + 1;
  }
  const countKeys = sortedKeys(counts), actualKeys = sortedKeys(actualCounts);
  if (JSON.stringify(countKeys) !== JSON.stringify(actualKeys) || countKeys.some(key => expectedCounts[key] !== actualCounts[key])) {
    addDiagnostic(result, 'inventory_count_mismatch');
    return false;
  }
  const ordered = [...entries].sort();
  const digest = createHash('sha256').update(ordered.join('\n')).digest('hex');
  result.inventoryCounts = { ...expectedCounts };
  result.inventoryEntries = [...entries];
  result.claimedInventoryDigest = typeof receipt.inventoryDigest === 'string' ? receipt.inventoryDigest : null;
  result.computedInventoryDigest = digest;
  if (result.claimedInventoryDigest !== digest) {
    addDiagnostic(result, 'inventory_digest_mismatch');
    return false;
  }
  return true;
}

function validateDeclarations(result: JuicefsRecoveryAbsenceEvidence, receipt: Record<string, unknown>, options: JuicefsRecoveryAbsenceEvidenceOptions): void {
  const context = {
    hostId: receipt.executingHostId,
    localIncidentId: receipt.localIncidentId,
    inventoryCounts: receipt.inventoryCounts,
    inventoryEntries: receipt.inventoryEntries,
  };
  const append = (target: string[], values: unknown, code: string): void => {
    if (!Array.isArray(values) || values.length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) {
      result.overflowed = true; addDiagnostic(result, code); return;
    }
    for (const item of values) {
      if (typeof item !== 'string' || target.length >= JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) {
        result.overflowed = true; addDiagnostic(result, 'semantic_output_overflow'); return;
      }
      target.push(item);
    }
  };
  const boundedInput = (value: unknown, code: string): unknown[] | null => {
    if (!Array.isArray(value) || value.length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) {
      result.overflowed = true; addDiagnostic(result, code); return null;
    }
    return value;
  };
  const requireSchemaForObligations = (version: unknown, obligations: unknown, kind: string): void => {
    if (version !== undefined) return;
    if (Array.isArray(obligations) && obligations.length > 0) {
      result.missing.push(`${kind}_declarations`); result.unsupported.push(`${kind}_declaration_schema_omitted`);
    } else if (obligations !== undefined && !Array.isArray(obligations)) {
      result.overflowed = true; addDiagnostic(result, 'obligation_input_overflow');
    }
  };
  requireSchemaForObligations(receipt.quotaDeclarationSchemaVersion, options.quotaObligations, 'quota');
  requireSchemaForObligations(receipt.gitQuotaDeclarationSchemaVersion, options.gitQuotaObligations, 'git_quota');
  requireSchemaForObligations(receipt.rootTransportDeclarationSchemaVersion, options.rootTransportObligations, 'root_transport');
  if (receipt.quotaDeclarationSchemaVersion === 1) {
    const declarations = boundedInput(receipt.quotaDeclarations, 'declaration_input_overflow');
    const obligations = boundedInput(options.quotaObligations ?? [], 'obligation_input_overflow');
    if (declarations && obligations) {
      const binding = bindJuicefsQuotaDeclarations({ ...context, quotaDeclarationSchemaVersion: 1 }, declarations, obligations);
      append(result.missing, binding.missing, 'semantic_output_overflow'); append(result.conflicts, binding.conflicts, 'semantic_output_overflow'); append(result.unsupported, binding.unsupported, 'semantic_output_overflow');
    }
  }
  if (receipt.gitQuotaDeclarationSchemaVersion === 1) {
    const declarations = boundedInput(receipt.gitQuotaDeclarations, 'declaration_input_overflow');
    const obligations = boundedInput(options.gitQuotaObligations ?? [], 'obligation_input_overflow');
    if (declarations && obligations) {
      const binding = bindJuicefsGitQuotaDeclarations({ ...context, gitQuotaDeclarationSchemaVersion: 1 }, declarations, obligations);
      append(result.missing, binding.missing, 'semantic_output_overflow'); append(result.conflicts, binding.conflicts, 'semantic_output_overflow'); append(result.unsupported, binding.unsupported, 'semantic_output_overflow');
    }
  }
  if (receipt.rootTransportDeclarationSchemaVersion === 1) {
    const declarations = boundedInput(receipt.rootTransportDeclarations, 'declaration_input_overflow');
    const obligations = boundedInput(options.rootTransportObligations ?? [], 'obligation_input_overflow');
    if (declarations && obligations) {
      const binding = bindJuicefsRootTransportDeclarations({ ...context, rootTransportDeclarationSchemaVersion: 1 }, declarations, obligations);
      append(result.missing, binding.missing, 'semantic_output_overflow'); append(result.conflicts, binding.conflicts, 'semantic_output_overflow'); append(result.unsupported, binding.unsupported, 'semantic_output_overflow');
    }
  }
  result.missing = [...new Set(result.missing)].sort();
  result.conflicts = [...new Set(result.conflicts)].sort();
  result.unsupported = [...new Set(result.unsupported)].sort();
}

function validateReceiptShape(result: JuicefsRecoveryAbsenceEvidence, value: unknown): value is JuicefsRecoveryAbsenceReceipt {
  if (!isRecord(value)) { addDiagnostic(result, 'receipt_not_object'); return false; }
  const unknown = sameKeys(value, [...BASE_RECEIPT_KEYS, ...OPTIONAL_RECEIPT_KEYS]);
  if (unknown !== null) { addDiagnostic(result, 'unrecognized_receipt_field'); return false; }
  if (value.kind !== 'juicefs_recovery_absence' || value.state !== 'proved' || value.activeFence !== true
    || value.frozenAggregateDigest !== ''
    || value.checkpointDeclarationSchemaVersion !== 1 || !validateCheckpointDeclarations(result, value.checkpointDeclarations)) {
    addDiagnostic(result, 'receipt_shape_invalid'); return false;
  }
  const ids = [
    'operationId', 'attempt', 'roundId', 'fleetDigest', 'participantDigest', 'obligationDigest',
    'globalIncidentId', 'localIncidentId', 'sourceHostId', 'recoveryLeaseId', 'executingHostId',
    'previousRootGeneration', 'rootGeneration', 'agentGeneration', 'namespaceFingerprint', 'filesystemUuid',
    'bootId', 'currentAgentGeneration', 'currentRootGeneration', 'currentClientGeneration',
  ] as const;
  if (!ids.every(field => isId(value[field])) || !isHash(value.inventoryDigest) || !isHash(value.perHostProofDigest)) {
    addDiagnostic(result, 'receipt_identity_invalid'); return false;
  }
  for (const [version, declarations] of [
    ['quotaDeclarationSchemaVersion', 'quotaDeclarations'],
    ['gitQuotaDeclarationSchemaVersion', 'gitQuotaDeclarations'],
    ['rootTransportDeclarationSchemaVersion', 'rootTransportDeclarations'],
  ] as const) {
    if (value[version] !== undefined && (value[version] !== 1 || !Array.isArray(value[declarations]))) {
      addDiagnostic(result, 'declaration_shape_invalid'); return false;
    }
    if (value[version] === undefined && value[declarations] !== undefined) {
      addDiagnostic(result, 'declaration_shape_invalid'); return false;
    }
    if (value[version] === 1) {
      if ((value[declarations] as unknown[]).length > JUICEFS_RECOVERY_ABSENCE_MAX_BINDER_ITEMS) {
        result.overflowed = true;
        addDiagnostic(result, 'declaration_input_overflow');
        return false;
      }
      const keys = version === 'quotaDeclarationSchemaVersion' ? QUOTA_KEYS : version === 'gitQuotaDeclarationSchemaVersion' ? GIT_KEYS : ROOT_KEYS;
      const required = keys.filter(key => key !== 'operationId' && key !== 'ackOperationId' && key !== 'newAttachEpoch');
      const fields = version === 'rootTransportDeclarationSchemaVersion'
        ? { ...stringFields('attachmentId', 'volumeId', 'organizationId', 'namespaceFingerprint', 'volumeGeneration', 'incidentId', 'agentGeneration', 'previousRootGeneration', 'rootGeneration', 'ackOperationId', 'state', 'sourceFingerprint'), version: integerField, attachEpoch: integerField, newAttachEpoch: integerField }
        : version === 'quotaDeclarationSchemaVersion'
          ? { ...stringFields('volumeId', 'organizationId', 'namespaceFingerprint', 'volumeGeneration', 'incidentId', 'quotaRepairLeaseId', 'agentGeneration', 'previousRootGeneration', 'rootGeneration', 'operationId', 'ackOperationId', 'state', 'sourceFingerprint'), version: integerField, quotaBytes: integerField, inodeQuota: integerField, logicalBytes: integerField, logicalInodes: integerField }
          : { ...stringFields('projectId', 'organizationId', 'namespaceFingerprint', 'incidentId', 'quotaRepairLeaseId', 'agentGeneration', 'previousRootGeneration', 'rootGeneration', 'operationId', 'ackOperationId', 'state', 'sourceFingerprint'), version: integerField, projectQuotaBytes: integerField, projectInodeQuota: integerField, logicalBytes: integerField, logicalInodes: integerField };
      if (!(value[declarations] as unknown[]).every(item => validateNestedObject(result, item, keys, 'declaration_field_invalid', required, fields))) return false;
    }
  }
  return true;
}

function validateExpectedTuple(result: JuicefsRecoveryAbsenceEvidence, receipt: JuicefsRecoveryAbsenceReceipt, options: JuicefsRecoveryAbsenceEvidenceOptions): boolean {
  if (!validRequest(options.expectedRequest)) { addDiagnostic(result, 'expected_request_invalid'); return false; }
  const destination = options.authenticatedDestination;
  if (!isRecord(destination) || !isId(destination.hostId) || !isId(destination.operationId) || destination.commandOp !== COMMAND_OP) {
    addDiagnostic(result, 'authenticated_destination_invalid'); return false;
  }
  const expected = options.expectedRequest;
  const pairs: [unknown, unknown][] = [
    [receipt.operationId, expected.operationId], [receipt.attempt, expected.attempt], [receipt.roundId, expected.roundId],
    [receipt.fleetDigest, expected.fleetDigest], [receipt.participantDigest, expected.participantDigest], [receipt.obligationDigest, expected.obligationDigest],
    [receipt.globalIncidentId, expected.globalIncidentId], [receipt.localIncidentId, expected.localIncidentId], [receipt.sourceHostId, expected.sourceHostId],
    [receipt.recoveryLeaseId, expected.recoveryLeaseId], [receipt.executingHostId, expected.executingHostId], [receipt.previousRootGeneration, expected.previousRootGeneration],
    [receipt.rootGeneration, expected.rootGeneration], [receipt.agentGeneration, expected.agentGeneration], [receipt.namespaceFingerprint, expected.namespaceFingerprint], [receipt.filesystemUuid, expected.filesystemUuid],
  ];
  if (destination.hostId !== expected.executingHostId || destination.operationId !== expected.operationId || pairs.some(([actual, want]) => actual !== want)) {
    addDiagnostic(result, 'proof_identity_mismatch'); return false;
  }
  return true;
}

function validateProofDigest(result: JuicefsRecoveryAbsenceEvidence, receipt: JuicefsRecoveryAbsenceReceipt): boolean {
  const parts = [
    receipt.roundId, receipt.fleetDigest, receipt.participantDigest, receipt.obligationDigest, receipt.operationId, receipt.attempt,
    receipt.bootId, receipt.currentAgentGeneration, receipt.currentRootGeneration, receipt.currentClientGeneration, receipt.inventoryDigest,
  ];
  result.proofParts = parts;
  const digest = createHash('sha256').update(parts.join('\0')).digest('hex');
  result.claimedPerHostProofDigest = receipt.perHostProofDigest;
  result.computedPerHostProofDigest = digest;
  if (digest !== receipt.perHostProofDigest) { addDiagnostic(result, 'proof_digest_mismatch'); return false; }
  return true;
}

/** Parse and validate a public Go `prove` result.  All expected identities are
 * supplied by the CP command/round snapshot; no identity is learned from the
 * response.  This function has no database, dispatch, or authority side
 * effects. */
export function parseJuicefsRecoveryAbsenceEvidence(value: unknown, options: JuicefsRecoveryAbsenceEvidenceOptions): JuicefsRecoveryAbsenceEvidence {
  const document = canonical(value);
  const result = baseResult(document.encoded === null ? null : createHash('sha256').update(document.encoded).digest('hex'), document.overflowed);
  if (document.encoded === null) {
    addDiagnostic(result, document.overflowed ? 'receipt_too_large' : 'response_not_json'); return result;
  }
  const parsed = JSON.parse(document.encoded) as unknown;
  // A persisted Go state may carry a nil checkpoint slice; its public map
  // therefore serializes `checkpointDeclarations:null`. That is equivalent to
  // the documented empty list only when the inventory also has no checkpoint
  // journal. Never normalize a nil slice beside a nonzero inventory count.
  const sanitized = isRecord(parsed) && parsed.checkpointDeclarations === null && isRecord(parsed.inventoryCounts)
    && (parsed.inventoryCounts.runtime_checkpoints === undefined || parsed.inventoryCounts.runtime_checkpoints === 0)
    ? { ...parsed, checkpointDeclarations: [] } : parsed;
  if (!validateReceiptShape(result, sanitized)) return result;
  const receipt = sanitized as JuicefsRecoveryAbsenceReceipt;
  if (!validateExpectedTuple(result, receipt, options) || !validateInventory(result, receipt) || !validateProofDigest(result, receipt)) return result;
  // Only copy arrays after all shape checks have succeeded.  A rejected
  // null/non-iterable field must remain a bounded diagnostic, never throw from
  // the collector itself or leak unchecked nested data to its caller.
  // The bounded canonical document is also the sanitization boundary: the
  // returned receipt contains only plain JSON values that passed the exact
  // nested schemas, never caller-owned objects/getters/prototypes.
  result.receipt = receipt;
  validateDeclarations(result, result.receipt!, options);
  result.envelopeValid = true;
  // The prove envelope may faithfully inventory residual journal kinds that
  // this first CP slice does not semantically bind. They remain explicit in
  // unsupportedResidualKinds and keep completeRecoveryCoverage false; they
  // are not silently treated as a conflict or as full recovery authority.
  result.semanticAccepted = !result.overflowed && result.conflicts.length === 0
    && result.missing.length === 0 && result.unsupported.length === 0;
  result.accepted = result.semanticAccepted;
  return result;
}

export const validateJuicefsRecoveryAbsenceProveReceipt = parseJuicefsRecoveryAbsenceEvidence;
export const parseJuicefsRecoveryAbsenceProveReceipt = parseJuicefsRecoveryAbsenceEvidence;
