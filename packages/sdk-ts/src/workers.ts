// A WORKER'S MANIFEST, FROM ITS WRANGLER CONFIG — for the one-module API
// upload (POST /v1/workers/{name}/versions). It expresses what that path can
// carry: Durable Objects, services, string vars, the compatibility date and
// flags, and limits. Everything else celld can deploy (KV, R2, queues,
// workflows, D1, assets, crons, Worker Loaders, containers, define/rules)
// needs `celld deploy` itself, through the worker's
// storage endpoint (`pt worker deploy`), and is REFUSED here by name rather
// than dropped: a manifest without the binding deploys fine and the Worker
// finds env.KV undefined at its first request. The shape is pinned against
// manifests celld 0.6.2 wrote (test/fixtures/celld-manifest*.json).

export type WranglerConfig = {
  name: string;
  main?: string;
  compatibility_date?: string;
  vars?: Record<string, unknown>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string; script_name?: string }> };
  migrations?: Array<{ tag?: string; new_classes?: string[]; new_sqlite_classes?: string[] }>;
  services?: Array<{ binding: string; service: string; environment?: string }>;
  limits?: { cpu_ms?: number; subrequests?: number };
  compatibility_flags?: string[];
  [k: string]: unknown;
};

/** The longest `limits.cpu_ms` a config may set: Cloudflare's maximum, and Platinum's celld's. */
export const MAX_CPU_MS = 300_000;
/** The most `limits.subrequests` a config may set: Cloudflare's paid maximum, and Platinum's celld's. */
export const MAX_SUBREQUESTS = 10_000_000;

/**
 * The config's `limits`, as `celld deploy` writes it into the manifest. Without
 * one a request gets 30 s of CPU and 10 000 subrequests (Cloudflare's paid
 * defaults); `cpu_ms` sets 1 ms to 5 min, `subrequests` 1 to 10 000 000. Any
 * other key is refused, as celld refuses it.
 */
function wranglerLimits(limits: unknown): { cpu_ms?: number; subrequests?: number } | undefined {
  if (limits === undefined) return undefined;
  if (typeof limits !== 'object' || limits === null || Array.isArray(limits)) throw new Error('`limits` must be an object, like { "cpu_ms": 30000 }');
  const other = Object.keys(limits).find((k) => k !== 'cpu_ms' && k !== 'subrequests');
  if (other) throw new Error(`\`limits.${other}\` is not supported; Workers understand \`limits.cpu_ms\` and \`limits.subrequests\``);
  const { cpu_ms: ms, subrequests } = limits as { cpu_ms?: unknown; subrequests?: unknown };
  const out: { cpu_ms?: number; subrequests?: number } = {};
  if (ms !== undefined) {
    if (!Number.isInteger(ms) || (ms as number) < 1 || (ms as number) > MAX_CPU_MS) throw new Error(`\`limits.cpu_ms\` must be a whole number of milliseconds from 1 to ${MAX_CPU_MS}`);
    out.cpu_ms = ms as number;
  }
  if (subrequests !== undefined) {
    if (!Number.isInteger(subrequests) || (subrequests as number) < 1 || (subrequests as number) > MAX_SUBREQUESTS) throw new Error(`\`limits.subrequests\` must be a whole number from 1 to ${MAX_SUBREQUESTS}`);
    out.subrequests = subrequests as number;
  }
  return out;
}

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
/** Wrangler keys only `celld deploy` can deploy — see the header. */
export const CELLD_ONLY_KEYS = ['kv_namespaces', 'r2_buckets', 'queues', 'workflows', 'd1_databases', 'assets', 'triggers', 'worker_loaders', 'containers', 'define', 'rules'] as const;

export function manifestFromWrangler(cfg: WranglerConfig): WorkerManifestInput {
  if (!cfg.name) throw new Error('wrangler config has no `name`');
  const celldOnly = CELLD_ONLY_KEYS.filter((k) => cfg[k] !== undefined && !(Array.isArray(cfg[k]) && (cfg[k] as unknown[]).length === 0));
  if (celldOnly.length) throw new Error(`${celldOnly.join(', ')}: only \`celld deploy\` can deploy ${celldOnly.length === 1 ? 'this' : 'these'} — use \`pt worker deploy\` with celld, or workers.storageCredentials()`);
  // celld refuses a non-string var ("var binding X must be a string"); so does this.
  for (const [k, v] of Object.entries(cfg.vars ?? {})) if (typeof v !== 'string') throw new Error(`var ${k} must be a string, as celld requires`);
  const limits = wranglerLimits(cfg.limits);
  // celld deploy copies the flags into the manifest as they are, and the node
  // reads them at run time (js_rpc, websocket_standard_binary_type,
  // delete_all_deletes_alarm, …); dropping them ran the Worker without them.
  const flags = cfg.compatibility_flags;
  if (flags !== undefined && (!Array.isArray(flags) || flags.some((f) => typeof f !== 'string'))) throw new Error('`compatibility_flags` must be an array of strings, as celld requires');
  const doBindings = cfg.durable_objects?.bindings ?? [];
  const doClasses = doBindings.map((b) => b.class_name);
  const sqlite = Array.from(new Set((cfg.migrations ?? []).flatMap((m) => m.new_sqlite_classes ?? [])));
  const newClasses = Array.from(new Set((cfg.migrations ?? []).flatMap((m) => m.new_classes ?? [])));
  const bindings: Array<Record<string, unknown>> = [
    ...doBindings.map((b) => ({ class_name: b.class_name, name: b.name, type: 'durable_object_namespace', ...(b.script_name ? { script_name: b.script_name } : {}) })),
    // celld's order: Durable Objects, then services, then vars sorted by name.
    ...(cfg.services ?? []).map((sv) => ({ name: sv.binding, service: sv.service, type: 'service', ...(sv.environment ? { environment: sv.environment } : {}) })),
    ...Object.entries(cfg.vars ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, v]) => ({ name, text: v as string, type: 'plain_text' })),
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
      ...(flags ? { compatibility_flags: flags } : {}),
      ...(limits ? { limits } : {}),
      main_module: 'index.js',
      migrations,
    },
  };
}
