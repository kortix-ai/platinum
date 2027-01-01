// The public names of what POST /v1/volumes/{v}/convert makes a volume, and
// the volume type (fs_type) each one is. The one place they are spelled: the
// route, the OpenAPI registry (and so the generated SDK types, which the SDKs,
// CLI and MCP read) take them from here. Imports nothing, so the DB-free
// OpenAPI emitter can load it.

export const CONVERT_TARGETS = ['shared', 'block'] as const;
export type ConvertTarget = typeof CONVERT_TARGETS[number];

/** The fs_type a conversion to each target leaves the volume with. */
export const CONVERT_FS_TYPE: Record<ConvertTarget, 'sharedfs' | 'block'> = { shared: 'sharedfs', block: 'block' };

export const isConvertTarget = (v: unknown): v is ConvertTarget => (CONVERT_TARGETS as readonly unknown[]).includes(v);

/** The 400 a body with another target gets. */
export const CONVERT_TARGETS_TEXT = CONVERT_TARGETS.map((t) => `"${t}"`).join(' or ');
