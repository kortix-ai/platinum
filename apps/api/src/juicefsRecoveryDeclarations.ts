/** Pure, fail-closed binding for the supplementary host quota declaration.
 * This is only a semantic inventory reader. The caller must validate the
 * enclosing per-host cryptographic proof before using this result; quota
 * coverage can never complete filesystem recovery coverage. */
export type JuicefsQuotaBinding = {
  quotaCovered: string[]; missing: string[]; unsupported: string[]; conflicts: string[];
  completeRecoveryCoverage: false;
};
export type JuicefsQuotaDeclarationContext = {
  hostId: string; localIncidentId: string; recoveryLeaseId?: string;
  quotaDeclarationSchemaVersion: number; inventoryEntries: readonly string[];
  inventoryCounts: Record<string, unknown>;
};
export type JuicefsQuotaObligation = {
  resourceKind: string; resourceId: string; organizationId: string;
  participantHostId: string; participantLocalIncidentId: string;
  canonicalDeclaration: Record<string, unknown>; localTuple: Record<string, unknown>;
};

const GIB = 1_073_741_824;
const binding = (parts: Partial<JuicefsQuotaBinding> = {}): JuicefsQuotaBinding => ({ quotaCovered: [], missing: [], unsupported: [], conflicts: [], completeRecoveryCoverage: false, ...parts });
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeInteger = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
// These are opaque canonical decimal strings, not JavaScript numbers: a real
// agent generation may be a 19-digit nanosecond value above MAX_SAFE_INTEGER.
const decimal = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value);
const publicRoot = (value: unknown) => value === '0' || (decimal(value) && value !== '0');
const id = (value: unknown): value is string => typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value);
const key = (o: JuicefsQuotaObligation) => `${o.participantHostId}\u0000${o.participantLocalIncidentId}\u0000${o.organizationId}\u0000${o.resourceId}`;

function validObligation(value: unknown): value is JuicefsQuotaObligation {
  if (!isRecord(value) || value.resourceKind !== 'volume_quota' || !id(value.resourceId) || !id(value.organizationId)
    || !id(value.participantHostId) || !id(value.participantLocalIncidentId) || !isRecord(value.canonicalDeclaration) || !isRecord(value.localTuple)) return false;
  const canonical = value.canonicalDeclaration, tuple = value.localTuple;
  return decimal(canonical.volumeGeneration) && safeInteger(canonical.quotaBytes) !== null && safeInteger(canonical.inodeQuota) !== null
    && hex64(canonical.namespaceFingerprint) && id(tuple.incidentId) && publicRoot(tuple.previousRootGeneration)
    && publicRoot(tuple.rootGeneration) && decimal(tuple.agentGeneration) && decimal(tuple.reportedVolumeGeneration)
    && safeInteger(tuple.reportedQuotaBytes) !== null && safeInteger(tuple.reportedInodeQuota) !== null;
}
function missingFor(obligations: readonly unknown[]): string[] {
  const values: string[] = [];
  for (const candidate of obligations) if (validObligation(candidate)) values.push(key(candidate));
  return [...new Set(values)].sort();
}

/** The public projection is accepted only when every quota declaration has a
 * unique exact inventory filename and source hash. This does not repeat the
 * caller's whole-crypto proof validation. */
function inventoryError(context: unknown, declarations: unknown): string | null {
  if (!isRecord(context) || context.quotaDeclarationSchemaVersion !== 1 || !id(context.hostId)
    || !id(context.localIncidentId) || !isRecord(context.inventoryCounts)
    || !Array.isArray(context.inventoryEntries) || !Array.isArray(declarations)) return 'invalid-context';
  const countField = context.inventoryCounts.quota_recovery;
  const count = countField === undefined ? 0 : safeInteger(countField);
  if (count === null || count < 0) return 'invalid-context';
  const entries = new Map<string, string>();
  for (const entry of context.inventoryEntries) {
    if (typeof entry !== 'string' || !entry.startsWith('quota_recovery/')) continue;
    const match = /^quota_recovery\/([A-Za-z0-9_-]+)\.json\/([0-9a-f]{64})$/.exec(entry);
    if (!match || entries.has(match[1])) return 'invalid-inventory';
    entries.set(match[1], match[2]);
  }
  if (entries.size !== count || declarations.length !== count) return 'invalid-inventory';
  const declared = new Set<string>();
  for (const value of declarations) {
    if (!isRecord(value) || !id(value.volumeId) || !hex64(value.sourceFingerprint) || declared.has(value.volumeId)
      || entries.get(value.volumeId) !== value.sourceFingerprint) return 'invalid-inventory';
    declared.add(value.volumeId);
  }
  return declared.size === entries.size ? null : 'invalid-inventory';
}
function validPhase(declaration: Record<string, unknown>, context: Record<string, unknown>): boolean {
  const state = declaration.state, repair = declaration.operationId, ack = declaration.ackOperationId;
  if (state !== 'required' && state !== 'repairing' && state !== 'ready' && state !== 'acknowledged' && state !== 'manual_required') return false;
  const bytes = safeInteger(declaration.logicalBytes), inodes = safeInteger(declaration.logicalInodes);
  if (bytes === null || inodes === null || bytes < 0 || inodes < 0) return false;
  const identityTuple = id(declaration.incidentId) && decimal(declaration.agentGeneration)
    && publicRoot(declaration.previousRootGeneration) && publicRoot(declaration.rootGeneration)
    && declaration.incidentId === context.localIncidentId && declaration.previousRootGeneration !== '0' && declaration.rootGeneration !== '0';
  // Initial and manual fences are useful history but are never authority.
  if (state === 'manual_required' || !identityTuple) return false;
  // A root may write `required` before CP has assigned any child repair lease.
  // This proves identity only; it is not repair/acknowledgement authority.
  if (state === 'required') return (declaration.quotaRepairLeaseId === undefined || declaration.quotaRepairLeaseId === '' || id(declaration.quotaRepairLeaseId))
    && (repair === undefined || repair === '') && (ack === undefined || ack === '');
  // Later states retain a child lease/op receipt as format-checked evidence.
  // Binding it to the global recovery lease or operation is deliberately a
  // later durable-operation phase, outside this semantic inventory reader.
  if (!id(declaration.quotaRepairLeaseId) || !id(repair)) return false;
  if (state === 'repairing') return ack === undefined || ack === '';
  if (bytes > (declaration.quotaBytes as number) || inodes > (declaration.inodeQuota as number)) return false;
  return state === 'ready' ? (ack === undefined || ack === '') : (id(ack) && ack !== repair);
}
function declarationMatches(value: unknown, obligation: JuicefsQuotaObligation, context: Record<string, unknown>): boolean {
  if (!isRecord(value) || value.version !== 1 || !id(value.volumeId) || !id(value.organizationId) || !hex64(value.namespaceFingerprint)
    || !decimal(value.volumeGeneration) || safeInteger(value.quotaBytes) === null || safeInteger(value.inodeQuota) === null
    || (value.quotaBytes as number) < GIB || (value.quotaBytes as number) % GIB !== 0 || (value.inodeQuota as number) < 1
    || !validPhase(value, context)) return false;
  const canonical = obligation.canonicalDeclaration, tuple = obligation.localTuple;
  return value.volumeId === obligation.resourceId && value.organizationId === obligation.organizationId
    && value.volumeGeneration === canonical.volumeGeneration && value.quotaBytes === canonical.quotaBytes
    && value.inodeQuota === canonical.inodeQuota && value.namespaceFingerprint === canonical.namespaceFingerprint
    && value.incidentId === obligation.participantLocalIncidentId && value.incidentId === tuple.incidentId
    && value.previousRootGeneration === tuple.previousRootGeneration && value.rootGeneration === tuple.rootGeneration
    && value.agentGeneration === tuple.agentGeneration && value.volumeGeneration === tuple.reportedVolumeGeneration
    && value.quotaBytes === tuple.reportedQuotaBytes && value.inodeQuota === tuple.reportedInodeQuota;
}

export function bindJuicefsQuotaDeclarations(context: unknown, declarations: unknown, obligations: unknown): JuicefsQuotaBinding {
  try {
    const allObligations = Array.isArray(obligations) ? obligations : [];
    const missing = missingFor(allObligations), error = inventoryError(context, declarations);
    if (error) return binding({ missing, unsupported: [error] });
    const valid = allObligations.filter(validObligation), invalidObligations = valid.length !== allObligations.length;
    const c = context as Record<string, unknown>;
    const covered: string[] = [], unsupported: string[] = invalidObligations ? ['invalid-obligation'] : [], conflicts: string[] = [];
    const obligationCounts = new Map<string, number>();
    for (const obligation of valid) {
      const claim = key(obligation);
      obligationCounts.set(claim, (obligationCounts.get(claim) ?? 0) + 1);
    }
    const duplicateClaims = new Set([...obligationCounts].filter(([, count]) => count > 1).map(([claim]) => claim));
    conflicts.push(...duplicateClaims);
    const claims = new Map<string, string[]>();
    for (const declaration of declarations as unknown[]) {
      const matches = valid.filter((obligation) => obligation.participantHostId === c.hostId
        && obligation.participantLocalIncidentId === c.localIncidentId && !duplicateClaims.has(key(obligation)) && declarationMatches(declaration, obligation, c));
      if (matches.length === 1) { const matched = key(matches[0]); const same = claims.get(matched) ?? []; same.push(matched); claims.set(matched, same); }
      else if (matches.length > 1) conflicts.push(...matches.map(key));
      else {
        const duplicateDeclarationClaim = isRecord(declaration) && typeof c.hostId === 'string' && typeof c.localIncidentId === 'string'
          && typeof declaration.organizationId === 'string' && typeof declaration.volumeId === 'string'
          ? [c.hostId, c.localIncidentId, declaration.organizationId, declaration.volumeId].join('\0') : '';
        if (!duplicateClaims.has(duplicateDeclarationClaim)) unsupported.push(isRecord(declaration) && typeof declaration.volumeId === 'string' ? declaration.volumeId : 'invalid-declaration');
      }
    }
    for (const [claim, entries] of claims) (entries.length === 1 ? covered : conflicts).push(claim);
    const conflictSet = new Set(conflicts), quotaCovered = [...new Set(covered)].filter((claim) => !conflictSet.has(claim)).sort();
    return binding({ quotaCovered, missing: missing.filter((claim) => !quotaCovered.includes(claim)), unsupported: [...new Set(unsupported)].sort(), conflicts: [...conflictSet].sort() });
  } catch {
    // Do not inspect a hostile getter/proxy again while reporting failure.
    return binding({ unsupported: ['malformed-input'] });
  }
}
