// How large a volume a customer may ask for is an operator policy, not a
// number this form gets to invent. The control plane publishes it on
// `GET /v1/volumes/limits`, the admin panel edits it, and the create form
// reads it — so raising the ceiling is a settings change, not a deploy.
//
// The form still validates locally, for one reason only: a refusal the user
// can read before they submit. The server stays the authority — everything
// here is a courtesy, and a mismatch (a limit lowered between the read and
// the submit) is resolved by the server's answer, never by this file.

export type VolumeCapacityLimits = {
  /** What the capacity field is pre-filled with. */
  defaultGib: number;
  /** The largest capacity the server will accept for a new volume. */
  maxGib: number;
  /** Always GiB. Carried so the label and the number cannot drift apart. */
  unit: 'GiB';
  /** Whether the control plane answered, or this is the offline fallback. */
  source: 'server' | 'fallback';
};

/** The smallest volume the product has ever offered. */
export const MIN_VOLUME_CAPACITY_GIB = 1;

// The fallback is deliberately the behaviour that shipped before the limits
// endpoint existed: the same 500 GiB form ceiling, and a 5 GiB default. A
// control plane that has not learned the route yet must keep working exactly
// as it did rather than refusing every create.
export const FALLBACK_VOLUME_CAPACITY: VolumeCapacityLimits = {
  defaultGib: 5,
  maxGib: 500,
  unit: 'GiB',
  source: 'fallback',
};

type ApiLike = { get: (path: string, opts?: unknown) => Promise<unknown> };

const positiveInteger = (value: unknown): number | null => {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
};

/**
 * Reads the org's capacity policy. Never rejects and never throws: any
 * refusal — a 404 from a control plane that predates the route, a network
 * failure, a body in a shape this build does not recognise — falls back to
 * the pre-existing behaviour. A create form that cannot open is a worse
 * failure than a create form whose ceiling is one deploy out of date.
 */
export async function loadVolumeCapacityLimits(api: ApiLike): Promise<VolumeCapacityLimits> {
  let body: unknown;
  try {
    body = await api.get('/v1/volumes/limits', { quiet: true });
  } catch {
    return FALLBACK_VOLUME_CAPACITY;
  }
  const capacity = (body as { capacity?: unknown } | null)?.capacity;
  if (!capacity || typeof capacity !== 'object') return FALLBACK_VOLUME_CAPACITY;
  const { default_gib, max_gib } = capacity as Record<string, unknown>;
  const maxGib = positiveInteger(max_gib);
  // A max is the whole point of the call; without one there is no policy to
  // apply and the fallback is the honest answer.
  if (maxGib == null) return FALLBACK_VOLUME_CAPACITY;
  // A default above the max would pre-fill the form with a value the server
  // is going to refuse, so the max wins. A missing default is the max's floor.
  const defaultGib = Math.min(positiveInteger(default_gib) ?? FALLBACK_VOLUME_CAPACITY.defaultGib, maxGib);
  return {
    defaultGib: Math.max(defaultGib, MIN_VOLUME_CAPACITY_GIB),
    maxGib,
    // `unit` is echoed by the server for readability; this form renders GiB
    // and nothing else, so it is never interpolated from the response.
    unit: 'GiB',
    source: 'server',
  };
}

export type VolumeCapacityCheck =
  | { ok: true; gib: number }
  | { ok: false; message: string };

/**
 * Mirrors the server's rule, and says what to do about it. "Invalid" is not
 * an answer a customer can act on: a capacity over the ceiling names the
 * ceiling and names who can raise it.
 */
export function validateVolumeCapacity(value: unknown, limits: VolumeCapacityLimits | null): VolumeCapacityCheck {
  const effective = limits ?? FALLBACK_VOLUME_CAPACITY;
  const text = typeof value === 'string' ? value.trim() : value;
  if (text === '' || text == null) return { ok: false, message: `Enter a capacity in ${effective.unit}.` };
  const gib = Number(text);
  if (!Number.isFinite(gib) || !Number.isInteger(gib)) {
    return { ok: false, message: `Capacity must be a whole number of ${effective.unit}.` };
  }
  if (gib < MIN_VOLUME_CAPACITY_GIB) {
    return { ok: false, message: `Volumes start at ${MIN_VOLUME_CAPACITY_GIB} ${effective.unit}.` };
  }
  if (gib > effective.maxGib) {
    return {
      ok: false,
      message: `Maximum volume size is ${effective.maxGib} ${effective.unit}. Ask your administrator to raise the limit.`,
    };
  }
  return { ok: true, gib };
}

/** The line under the capacity field. States the ceiling, so a refusal later
 *  is never the first time the number is mentioned. */
export function volumeCapacityHint(limits: VolumeCapacityLimits | null): string {
  const effective = limits ?? FALLBACK_VOLUME_CAPACITY;
  return `Between ${MIN_VOLUME_CAPACITY_GIB} and ${effective.maxGib} ${effective.unit}.`;
}
