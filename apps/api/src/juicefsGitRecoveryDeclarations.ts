/**
 * Pure, fail-closed binding for immutable Git project quota declarations.
 * The caller must validate the enclosing per-host cryptographic proof before
 * using this semantic result; this binder grants no recovery authority.
 */
export type JuicefsGitQuotaBinding = {
  gitCovered: string[];
  missing: string[];
  unsupported: string[];
  conflicts: string[];
  completeRecoveryCoverage: false;
};

export type JuicefsGitQuotaDeclarationContext = {
  hostId: string;
  localIncidentId: string;
  recoveryLeaseId?: string;
  gitQuotaDeclarationSchemaVersion: number;
  inventoryEntries: readonly string[];
  inventoryCounts: Record<string, unknown>;
};

export type JuicefsGitQuotaObligation = {
  resourceKind: string;
  resourceId: string;
  organizationId: string;
  participantHostId: string;
  participantLocalIncidentId: string;
  canonicalDeclaration: Record<string, unknown>;
  localTuple: Record<string, unknown>;
};

const GIB = 1_073_741_824;
const MAX_BYTES = 8192 * GIB;
const MAX_INODES = 100_000_000;
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
const hash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const generation = (v: unknown): v is string => typeof v === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(v);
const root = (v: unknown): v is string => generation(v);
const id = (v: unknown): v is string => typeof v === 'string' && v.length <= 128 && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(v);
const quotaBytes = (v: unknown): v is number => { const n = integer(v); return n !== null && n >= GIB && n <= MAX_BYTES && n % GIB === 0; };
const inodeQuota = (v: unknown): v is number => { const n = integer(v); return n !== null && n >= 1 && n <= MAX_INODES; };
const claimKey = (o: JuicefsGitQuotaObligation) => `${o.resourceKind}\u0000${o.participantHostId}\u0000${o.participantLocalIncidentId}\u0000${o.organizationId}\u0000${o.resourceId}`;

function validObligation(v: unknown): v is JuicefsGitQuotaObligation {
  if (!isRecord(v) || v.resourceKind !== 'git_project_quota' || !id(v.resourceId) || !id(v.organizationId)
    || !id(v.participantHostId) || !id(v.participantLocalIncidentId) || !isRecord(v.canonicalDeclaration) || !isRecord(v.localTuple)) return false;
  const c = v.canonicalDeclaration, t = v.localTuple;
  return quotaBytes(c.projectQuotaBytes) && inodeQuota(c.projectInodeQuota) && hash(c.namespaceFingerprint)
    && id(t.incidentId) && root(t.previousRootGeneration) && root(t.rootGeneration) && generation(t.agentGeneration)
    && id(t.projectId) && quotaBytes(t.reportedProjectQuotaBytes) && inodeQuota(t.reportedProjectInodeQuota) && hash(t.namespaceFingerprint);
}

function phaseValid(d: Record<string, unknown>, context: Record<string, unknown>): boolean {
  const state = d.state;
  if (state !== 'required' && state !== 'repairing' && state !== 'ready' && state !== 'acknowledged' && state !== 'manual_required') return false;
  if (state === 'manual_required') return false;
  const bytes = integer(d.logicalBytes), inodes = integer(d.logicalInodes);
  if (bytes === null || inodes === null || bytes < 0 || inodes < 0) return false;
  const identity = id(d.incidentId) && d.incidentId === context.localIncidentId && root(d.previousRootGeneration)
    && root(d.rootGeneration) && d.previousRootGeneration !== '0' && d.rootGeneration !== '0' && generation(d.agentGeneration);
  if (!identity) return false;
  const lease = d.quotaRepairLeaseId, operation = d.operationId, ack = d.ackOperationId;
  if (state === 'required') return (lease === undefined || lease === '' || id(lease)) && (operation === undefined || operation === '') && (ack === undefined || ack === '');
  if (!id(lease) || !id(operation)) return false;
  if (state === 'repairing') return ack === undefined || ack === '';
  if (bytes > (d.projectQuotaBytes as number) || inodes > (d.projectInodeQuota as number)) return false;
  return state === 'ready' ? ack === undefined || ack === '' : id(ack) && ack !== operation;
}

function matches(d: unknown, o: JuicefsGitQuotaObligation, context: Record<string, unknown>): boolean {
  if (!isRecord(d) || d.version !== 1 || !id(d.projectId) || !id(d.organizationId) || !hash(d.namespaceFingerprint)
    || !quotaBytes(d.projectQuotaBytes) || !inodeQuota(d.projectInodeQuota) || !phaseValid(d, context)) return false;
  const c = o.canonicalDeclaration, t = o.localTuple;
  return d.projectId === o.resourceId && d.organizationId === o.organizationId
    && d.projectQuotaBytes === c.projectQuotaBytes && d.projectInodeQuota === c.projectInodeQuota && d.namespaceFingerprint === c.namespaceFingerprint
    && d.projectId === t.projectId && d.namespaceFingerprint === t.namespaceFingerprint
    && d.incidentId === o.participantLocalIncidentId && d.incidentId === t.incidentId
    && d.previousRootGeneration === t.previousRootGeneration && d.rootGeneration === t.rootGeneration && d.agentGeneration === t.agentGeneration
    && d.projectQuotaBytes === t.reportedProjectQuotaBytes && d.projectInodeQuota === t.reportedProjectInodeQuota;
}

function inventoryError(context: unknown, declarations: unknown): string | null {
  if (!isRecord(context) || context.gitQuotaDeclarationSchemaVersion !== 1 || !id(context.hostId) || !id(context.localIncidentId)
    || !isRecord(context.inventoryCounts) || !Array.isArray(context.inventoryEntries) || !Array.isArray(declarations)) return 'invalid-context';
  const countValue = context.inventoryCounts.git_recovery;
  const count = countValue === undefined ? 0 : integer(countValue);
  if (count === null || count < 0) return 'invalid-context';
  const entries = new Map<string, string>();
  for (const entry of context.inventoryEntries) {
    if (typeof entry !== 'string' || !entry.startsWith('git_recovery/')) continue;
    const m = /^git_recovery\/([A-Za-z0-9_][A-Za-z0-9_-]*)\.json\/([0-9a-f]{64})$/.exec(entry);
    if (!m || entries.has(m[1])) return 'invalid-inventory';
    entries.set(m[1], m[2]);
  }
  if (entries.size !== count || declarations.length !== count) return 'invalid-inventory';
  const declared = new Set<string>();
  for (const d of declarations) {
    if (!isRecord(d) || !id(d.projectId) || !hash(d.sourceFingerprint) || declared.has(d.projectId) || entries.get(d.projectId) !== d.sourceFingerprint) return 'invalid-inventory';
    declared.add(d.projectId);
  }
  return declared.size === entries.size ? null : 'invalid-inventory';
}

const empty = (extra: Partial<JuicefsGitQuotaBinding> = {}): JuicefsGitQuotaBinding => ({ gitCovered: [], missing: [], unsupported: [], conflicts: [], completeRecoveryCoverage: false, ...extra });

export function bindJuicefsGitQuotaDeclarations(context: unknown, declarations: unknown, obligations: unknown): JuicefsGitQuotaBinding {
  try {
    const all = Array.isArray(obligations) ? obligations : [];
    const valid = all.filter(validObligation), invalidObligations = valid.length !== all.length, missing = [...new Set(valid.map(claimKey))].sort();
    const error = inventoryError(context, declarations);
    if (error) return empty({ missing, unsupported: all.length !== valid.length ? [error, 'invalid-obligation'] : [error] });
    const c = context as Record<string, unknown>;
    const counts = new Map<string, number>();
    for (const o of valid) counts.set(claimKey(o), (counts.get(claimKey(o)) ?? 0) + 1);
    const duplicate = new Set([...counts].filter(([, n]) => n > 1).map(([k]) => k));
    const conflicts = [...duplicate], covered: string[] = [], unsupported: string[] = invalidObligations ? ['invalid-obligation'] : [];
    const seen = new Map<string, number>();
    for (const d of declarations as unknown[]) {
      const found = valid.filter(o => !duplicate.has(claimKey(o)) && o.participantHostId === c.hostId && o.participantLocalIncidentId === c.localIncidentId && matches(d, o, c));
      if (found.length === 1) { const k = claimKey(found[0]); seen.set(k, (seen.get(k) ?? 0) + 1); }
      else if (found.length > 1) conflicts.push(...found.map(claimKey));
      else unsupported.push(isRecord(d) && typeof d.projectId === 'string' ? d.projectId : 'invalid-declaration');
    }
    for (const [k, n] of seen) (n === 1 ? covered : conflicts).push(k);
    const conflictSet = new Set(conflicts), gitCovered = [...new Set(covered)].filter(k => !conflictSet.has(k)).sort();
    return empty({ gitCovered, missing: missing.filter(k => !gitCovered.includes(k)), unsupported: [...new Set(unsupported)].sort(), conflicts: [...conflictSet].sort() });
  } catch { return empty({ unsupported: ['malformed-input'] }); }
}

// Friendly generic alias for callers that use the declaration family name.
export const bindJuicefsGitRecoveryDeclarations = bindJuicefsGitQuotaDeclarations;
