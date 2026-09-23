import { ValidationError } from './errors.js';

const STABLE_RESOURCE_ID = /^[A-Za-z0-9_-]+$/;

/** Validate and return an opaque API resource id for use as one URL segment. */
export function resourceIdSegment(value: string, label = 'resource id'): string {
  const id = String(value ?? '');
  if (id.length < 1 || id.length > 128 || !STABLE_RESOURCE_ID.test(id)) {
    throw new ValidationError(
      0,
      { field: label },
      `${label} must be 1-128 characters using only letters, numbers, underscore, or hyphen`,
      'invalid_resource_id',
    );
  }
  return id;
}

const VOLUME_REF = /^[A-Za-z0-9._-]{1,128}$/;

/** Validate a volume reference (a `vol_` id or a volume name, which may
 *  contain dots) for use as one URL segment. */
export function volumeRefSegment(value: string, label = 'volume'): string {
  const ref = String(value ?? '');
  if (!VOLUME_REF.test(ref) || /^\.+$/.test(ref)) {
    throw new ValidationError(
      0,
      { field: label },
      `${label} must be a volume id or a name of letters, numbers, '.', '_' or '-'`,
      'invalid_resource_id',
    );
  }
  return ref;
}

/** Validate a numeric TCP port before using it as a URL path segment. */
export function portSegment(value: unknown): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new ValidationError(0, { field: 'port' }, 'port must be an integer from 1 through 65535', 'invalid_port');
  }
  return String(value);
}
