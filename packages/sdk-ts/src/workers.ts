// A WORKER'S MANIFEST, FROM ITS WRANGLER CONFIG. celld writes one when it
// deploys; the Platinum deploy API takes the same fields from the client so a
// deployment needs no celld binary and no storage credentials. The shape is
// pinned against a manifest celld itself wrote (test/fixtures/celld-manifest.json).

export type WranglerConfig = {
  name: string;
  main?: string;
  compatibility_date?: string;
  vars?: Record<string, unknown>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string; script_name?: string }> };
  migrations?: Array<{ tag?: string; new_classes?: string[]; new_sqlite_classes?: string[] }>;
  /** Service bindings — the Platinum build adds `__PT_SELF` so a queue can call the Worker back. */
  services?: Array<{ binding: string; service: string; environment?: string }>;
  [k: string]: unknown;
};

export type WorkerManifestInput = {
  script_name: string;
  main_module: string;
  do_classes: string[];
  sqlite_classes: string[];
  raw_metadata: Record<string, unknown>;
};

/** wrangler.jsonc is JSON with comments and trailing commas; strip both, outside strings. */
export function parseJsonc(text: string): any {
  let out = '', i = 0, inStr = false;
  while (i < text.length) {
    const ch = text[i], next = text[i + 1];
    if (inStr) { out += ch; if (ch === '\\') { out += next ?? ''; i += 2; continue; } if (ch === '"') inStr = false; i++; continue; }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === '/' && next === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (ch === '/' && next === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i += 2; continue; }
    out += ch; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * The manifest fields for POST /v1/workers/{name}/versions. The module is
 * always uploaded as `index.js` (what celld names the bundle); `main` in the
 * config only says where the built file is on disk.
 */
export function manifestFromWrangler(cfg: WranglerConfig): WorkerManifestInput {
  if (!cfg.name) throw new Error('wrangler config has no `name`');
  const doBindings = cfg.durable_objects?.bindings ?? [];
  const doClasses = doBindings.map((b) => b.class_name);
  const sqlite = Array.from(new Set((cfg.migrations ?? []).flatMap((m) => m.new_sqlite_classes ?? [])));
  const newClasses = Array.from(new Set((cfg.migrations ?? []).flatMap((m) => m.new_classes ?? [])));
  const bindings: Array<Record<string, unknown>> = [
    ...doBindings.map((b) => ({ class_name: b.class_name, name: b.name, type: 'durable_object_namespace', ...(b.script_name ? { script_name: b.script_name } : {}) })),
    // celld's order: Durable Objects, then services, then vars. Dropping `services` deployed Workers whose
    // queue consumers never ran — the store had no binding to deliver through (measured on dev 2026-09-05).
    ...(cfg.services ?? []).map((sv) => ({ name: sv.binding, service: sv.service, type: 'service', ...(sv.environment ? { environment: sv.environment } : {}) })),
    ...Object.entries(cfg.vars ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, v]) => ({ name, text: typeof v === 'string' ? v : JSON.stringify(v), type: 'plain_text' })),
  ];
  const migrations: Record<string, string[]> = {};
  if (sqlite.length) migrations.new_sqlite_classes = sqlite;
  if (newClasses.length) migrations.new_classes = newClasses;
  return {
    script_name: cfg.name,
    main_module: 'index.js',
    do_classes: doClasses,
    sqlite_classes: sqlite,
    raw_metadata: {
      bindings,
      ...(cfg.compatibility_date ? { compatibility_date: cfg.compatibility_date } : {}),
      main_module: 'index.js',
      migrations,
    },
  };
}
