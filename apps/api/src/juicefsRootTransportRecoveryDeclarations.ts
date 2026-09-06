/**
 * Pure, fail-closed binding for the RO root-transport declaration inventory.
 *
 * This is a semantic projection only.  The caller remains responsible for
 * validating the enclosing host proof and for applying any durable recovery
 * authority.  In particular, a bound child list never proves full filesystem
 * recovery coverage.
 */
export type JuicefsRootTransportBinding = {
  rootTransportCovered: string[];
  missing: string[];
  unsupported: string[];
  conflicts: string[];
  completeRecoveryCoverage: false;
};

export type JuicefsRootTransportDeclarationContext = {
  hostId: string;
  localIncidentId: string;
  recoveryLeaseId?: string;
  rootTransportDeclarationSchemaVersion: number;
  inventoryEntries: readonly string[];
  inventoryCounts: Record<string, unknown>;
};

export type JuicefsRootTransportObligation = {
  resourceKind: string;
  resourceId: string;
  organizationId: string;
  participantHostId: string;
  participantLocalIncidentId: string;
  canonicalDeclaration: Record<string, unknown>;
  localTuple: Record<string, unknown>;
};

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeInteger = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
const hex64 = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
// Generations are opaque decimal strings because Go can emit 19 digits.
const decimal = (value: unknown): value is string => typeof value === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(value);
const nonzeroDecimal = (value: unknown): value is string => decimal(value) && value !== '0';
const id = (value: unknown): value is string => typeof value === 'string' && value.length <= 128 && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(value);
const positiveEpoch = (value: unknown): value is number => {
  const n = safeInteger(value);
  return n !== null && n > 0;
};

const claimKey = (obligation: JuicefsRootTransportObligation): string =>
  `${obligation.resourceKind}\u0000${obligation.participantHostId}\u0000${obligation.participantLocalIncidentId}\u0000${obligation.organizationId}\u0000${obligation.resourceId}`;

function validObligation(value: unknown): value is JuicefsRootTransportObligation {
  if (!isRecord(value) || value.resourceKind !== 'root_transport' || !id(value.resourceId) || !id(value.organizationId)
    || !id(value.participantHostId) || !id(value.participantLocalIncidentId)
    || !isRecord(value.canonicalDeclaration) || !isRecord(value.localTuple)) return false;
  const canonical = value.canonicalDeclaration;
  const tuple = value.localTuple;
  return id(canonical.volumeId) && decimal(canonical.volumeGeneration) && hex64(canonical.namespaceFingerprint)
    && id(canonical.attachmentId) && canonical.attachmentId === value.resourceId
    && id(canonical.attachmentHostId) && canonical.attachmentHostId === value.participantHostId
    && canonical.mode === 'ro' && positiveEpoch(canonical.attachEpoch)
    && id(tuple.incidentId) && nonzeroDecimal(tuple.previousRootGeneration) && nonzeroDecimal(tuple.rootGeneration)
    && decimal(tuple.agentGeneration) && id(tuple.volumeId) && decimal(tuple.reportedVolumeGeneration)
    && tuple.incidentId === value.participantLocalIncidentId && tuple.volumeId === canonical.volumeId
    && tuple.reportedVolumeGeneration === canonical.volumeGeneration && id(tuple.attachmentId)
    && tuple.attachmentId === canonical.attachmentId && positiveEpoch(tuple.attachEpoch)
    && tuple.attachEpoch === canonical.attachEpoch;
}

function declarationIdentity(value: Record<string, unknown>, context: Record<string, unknown>): boolean {
  return value.version === 1 && id(value.attachmentId) && id(value.volumeId) && id(value.organizationId)
    && hex64(value.namespaceFingerprint) && decimal(value.volumeGeneration) && positiveEpoch(value.attachEpoch)
    && id(value.incidentId) && nonzeroDecimal(value.previousRootGeneration) && nonzeroDecimal(value.rootGeneration)
    && decimal(value.agentGeneration) && value.incidentId === context.localIncidentId;
}

function declarationPhase(value: Record<string, unknown>, oldAttachEpoch: number): boolean {
  if (value.state === 'transport_required') {
    // Go's omitempty projection has neither field.  Do not reinterpret an ACK
    // or a next epoch attached to a required record as transport evidence.
    return value.ackOperationId === undefined && value.newAttachEpoch === undefined;
  }
  if (value.state !== 'acknowledged' || !id(value.ackOperationId)) return false;
  const next = safeInteger(value.newAttachEpoch);
  return next !== null && next > oldAttachEpoch;
}

function declarationMatches(value: unknown, obligation: JuicefsRootTransportObligation, context: Record<string, unknown>): boolean {
  if (!isRecord(value) || !declarationIdentity(value, context)) return false;
  const canonical = obligation.canonicalDeclaration;
  const tuple = obligation.localTuple;
  if (!declarationPhase(value, canonical.attachEpoch as number)) return false;
  return value.attachmentId === canonical.attachmentId && value.volumeId === canonical.volumeId
    && value.organizationId === obligation.organizationId && value.namespaceFingerprint === canonical.namespaceFingerprint
    && value.volumeGeneration === canonical.volumeGeneration && value.attachEpoch === canonical.attachEpoch
    && value.incidentId === obligation.participantLocalIncidentId && value.incidentId === tuple.incidentId
    && value.previousRootGeneration === tuple.previousRootGeneration && value.rootGeneration === tuple.rootGeneration
    && value.agentGeneration === tuple.agentGeneration && value.volumeId === tuple.volumeId
    && value.volumeGeneration === tuple.reportedVolumeGeneration && value.attachmentId === tuple.attachmentId
    && value.attachEpoch === tuple.attachEpoch;
}

function inventoryError(context: unknown, declarations: unknown): string | null {
  if (!isRecord(context) || context.rootTransportDeclarationSchemaVersion !== 1 || !id(context.hostId)
    || !id(context.localIncidentId) || !isRecord(context.inventoryCounts)
    || !Array.isArray(context.inventoryEntries) || !Array.isArray(declarations)) return 'invalid-context';
  const countValue = context.inventoryCounts.root_recovery;
  const count = countValue === undefined ? 0 : safeInteger(countValue);
  if (count === null || count < 0) return 'invalid-context';

  const entries = new Map<string, string>();
  for (const entry of context.inventoryEntries) {
    if (typeof entry !== 'string' || !entry.startsWith('root_recovery/')) continue;
    const match = /^root_recovery\/([A-Za-z0-9_][A-Za-z0-9_-]*)\.json\/([0-9a-f]{64})$/.exec(entry);
    if (!match || entries.has(match[1])) return 'invalid-inventory';
    entries.set(match[1], match[2]);
  }
  if (entries.size !== count || declarations.length !== count) return 'invalid-inventory';

  const declared = new Set<string>();
  for (const value of declarations) {
    if (!isRecord(value) || !id(value.attachmentId) || !hex64(value.sourceFingerprint)
      || declared.has(value.attachmentId) || entries.get(value.attachmentId) !== value.sourceFingerprint) return 'invalid-inventory';
    declared.add(value.attachmentId);
  }
  return declared.size === entries.size ? null : 'invalid-inventory';
}

const emptyBinding = (extra: Partial<JuicefsRootTransportBinding> = {}): JuicefsRootTransportBinding => ({
  rootTransportCovered: [], missing: [], unsupported: [], conflicts: [], completeRecoveryCoverage: false, ...extra,
});

export function bindJuicefsRootTransportDeclarations(
  context: unknown,
  declarations: unknown,
  obligations: unknown,
): JuicefsRootTransportBinding {
  try {
    const obligationsArray = Array.isArray(obligations);
    const allObligations = obligationsArray ? obligations : [];
    const valid = allObligations.filter(validObligation);
    const invalidObligations = !obligationsArray || valid.length !== allObligations.length;
    const missing = [...new Set(valid.map(claimKey))].sort();
    const error = inventoryError(context, declarations);
    if (error) {
      const unsupported = invalidObligations ? [error, 'invalid-obligation'] : [error];
      return emptyBinding({ missing, unsupported });
    }

    const c = context as Record<string, unknown>;
    const counts = new Map<string, number>();
    for (const obligation of valid) {
      const claim = claimKey(obligation);
      counts.set(claim, (counts.get(claim) ?? 0) + 1);
    }
    const duplicateClaims = new Set([...counts].filter(([, count]) => count > 1).map(([claim]) => claim));
    const conflicts = [...duplicateClaims];
    const unsupported: string[] = invalidObligations ? ['invalid-obligation'] : [];
    const matched = new Map<string, number>();

    for (const declaration of declarations as unknown[]) {
      const matches = valid.filter((obligation) => !duplicateClaims.has(claimKey(obligation))
        && obligation.participantHostId === c.hostId
        && obligation.participantLocalIncidentId === c.localIncidentId
        && declarationMatches(declaration, obligation, c));
      if (matches.length === 1) {
        const claim = claimKey(matches[0]);
        matched.set(claim, (matched.get(claim) ?? 0) + 1);
      } else if (matches.length > 1) {
        conflicts.push(...matches.map(claimKey));
      } else {
        unsupported.push(isRecord(declaration) && typeof declaration.attachmentId === 'string' ? declaration.attachmentId : 'invalid-declaration');
      }
    }

    const covered: string[] = [];
    for (const [claim, count] of matched) (count === 1 ? covered : conflicts).push(claim);
    const conflictSet = new Set(conflicts);
    const rootTransportCovered = [...new Set(covered)].filter((claim) => !conflictSet.has(claim)).sort();
    return emptyBinding({
      rootTransportCovered,
      missing: missing.filter((claim) => !rootTransportCovered.includes(claim)),
      unsupported: [...new Set(unsupported)].sort(),
      conflicts: [...conflictSet].sort(),
    });
  } catch {
    // Do not inspect hostile getters/proxies again while reporting failure.
    return emptyBinding({ unsupported: ['malformed-input'] });
  }
}
