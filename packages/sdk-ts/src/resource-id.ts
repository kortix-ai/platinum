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

/** Validate a numeric TCP port before using it as a URL path segment. */
export function portSegment(value: unknown): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new ValidationError(0, { field: 'port' }, 'port must be an integer from 1 through 65535', 'invalid_port');
  }
  return String(value);
}
