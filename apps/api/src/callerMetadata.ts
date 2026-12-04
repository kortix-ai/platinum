// Caller metadata: the free-form tags a caller attaches to a resource it makes.
// One size cap for every resource that takes them (sandboxes, browsers, saved
// browser profiles), so a tag set that fits one fits the others. Dependency
// free: the OpenAPI registry reads it too.

/** The most a resource's metadata may serialize to, as JSON text. */
export const METADATA_MAX_BYTES = 16 * 1024;
export const METADATA_TOO_LARGE = 'metadata too large (16 KiB max)';

/** Whether a metadata object fits the cap. */
export const metadataFits = (m: unknown): boolean => JSON.stringify(m).length <= METADATA_MAX_BYTES;
