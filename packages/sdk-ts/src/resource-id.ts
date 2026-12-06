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

/** A browser file's name (one name: no slash, no leading dot, no control character, at most 255
 *  bytes), percent-encoded into one URL segment. Refused here before any request. */
export function fileNameSegment(value: string): string {
  const name = String(value ?? '');
  // eslint-disable-next-line no-control-regex
  if (!name || name.startsWith('.') || name.includes('/') || /[\x00-\x1f\x7f]/.test(name) || new TextEncoder().encode(name).length > 255) {
    throw new ValidationError(0, { field: 'name' },
      'a file name is one name of at most 255 bytes, without a slash, a leading dot or a control character', 'invalid_file_name');
  }
  return encodeURIComponent(name);
}
