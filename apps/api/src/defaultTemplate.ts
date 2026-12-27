// The template a create gets when the caller names none.
//
// `pt-base` is the documented default, but templates are catalogue rows, not
// code: an environment only has one if an operator registered it, and prod had
// none for months. Every create that named no template (or named `pt-base` as
// the docs say to) was a 404 there.
//
// So the default resolves in two steps:
//   0. (only for an org given one, limits.org_overrides[org].defaultTemplate:
//      that template, own-org row first, then a global one; see
//      resolveOrgDefaultTemplate below. Nothing usable: on to step 1.)
//   1. a ready template with the configured name (PT_DEFAULT_TEMPLATE, default
//      `pt-base`), own-org row first, then a global one: unchanged behaviour
//      wherever an operator has registered it;
//   2. otherwise the default IMAGE, through the same inline-image path as
//      `image: { base_image }` on create. The first such create in an org builds
//      it once; later ones hit the content-addressed cache.
//
// `pt-base` is also accepted as an alias for the default when the caller names
// it explicitly, because that is what every published example does.
import { createHash } from 'node:crypto';
import { GPU_TEMPLATE_NAME } from './gpuTemplate';

export const DEFAULT_TEMPLATE_ALIAS = 'pt-base';

/** The template name a default create looks up first. */
export function defaultTemplateName(env: NodeJS.ProcessEnv = process.env): string {
  return env.PT_DEFAULT_TEMPLATE?.trim() || DEFAULT_TEMPLATE_ALIAS;
}

/** The image a default create builds from when no default template exists.
 *  Matches what pt-base was built from (python:3.12-slim, 1 vCPU / 512 MiB / 2 GiB). */
export function defaultImageSpec(env: NodeJS.ProcessEnv = process.env): {
  base_image: string; default_cpu: number; default_ram_mb: number; default_disk_gb: number;
} {
  return {
    base_image: env.PT_DEFAULT_IMAGE?.trim() || 'python:3.12-slim',
    default_cpu: 1,
    default_ram_mb: 512,
    default_disk_gb: 2,
  };
}

/** True when the requested template means "the default": absent, the
 *  documented alias, or the configured default name. */
export function isDefaultTemplateRequest(
  template: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (template == null || template.trim() === '') return true;
  const t = template.trim().toLowerCase();
  return t === DEFAULT_TEMPLATE_ALIAS || t === defaultTemplateName(env).toLowerCase();
}

/** The content hash of the default image's inline template. Same normalization
 *  as api/templates.ts hashImageSpec (a test pins the two together); kept here so
 *  this module stays free of the templates router. */
export function defaultImageHash(env: NodeJS.ProcessEnv = process.env): string {
  const stable = JSON.stringify({ base_image: defaultImageSpec(env).base_image, entrypoint: null, ready_cmd: null, steps: [] });
  return createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

/** The name a caller should see for a sandbox's template. A default create
 *  (no template, or `pt-base`) on an environment with no registered default is
 *  served by the default image's inline template (step 2 above):
 *  `inline-<hash>[-g<contract>][-<region>]` (`-g<N>` with
 *  flags.inline_guest_contract, guestContract.ts; `-<region>` outside the home
 *  region, inlineTemplateName.ts). That row is an implementation detail: report
 *  the alias the caller asked for, so a create echoes `pt-base` and a get/list
 *  agrees with it, whichever contract build served the box. */
export function displayTemplateName(name: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (name == null) return null;
  const inline = `inline-${defaultImageHash(env)}`;
  if (name === inline) return DEFAULT_TEMPLATE_ALIAS;
  if (!name.startsWith(inline + '-')) return name;
  return INLINE_SUFFIX.test(name.slice(inline.length + 1)) ? DEFAULT_TEMPLATE_ALIAS : name;
}

/** What may follow `inline-<hash>-` on a default build: a guest contract, a
 *  region hash, or both, in the order templates.ts composes them. */
const INLINE_SUFFIX = /^(?:g[1-9][0-9]*|[0-9a-f]{8}|g[1-9][0-9]*-[0-9a-f]{8})$/;

/** What resolveOrgDefaultTemplate judges of a template row. */
export type DefaultTemplateRow = { id: string; orgId: string | null; state: string; name?: string };

/** `row` as the default of a create without GPUs: null for a GPU template, whichever setting names it. It is 20 GB of
 *  driver and CUDA for nothing there, and larger than the small plans allow. */
export function withoutGpuTemplate<T extends { name?: string }>(row: T | null | undefined): T | null {
  return row && !GPU_TEMPLATE_NAME.test(row.name ?? '') ? row : null;
}

const ORG_DEFAULT_WARN_EVERY_MS = 60_000;
const orgDefaultWarnedAt = new Map<string, number>();

/**
 * One org's own default template (config.ts orgDefaultTemplate, the org setting
 * defaultTemplate), looked up with the create's own template lookup: the org's
 * row first, then a global one. The row is used when it is the org's own or a
 * global one (never another org's, whatever the lookup returned) and is ready
 * or building. Anything else (no setting, a name that matches nothing, a dead
 * row) is null, and the create falls back to the environment's default exactly
 * as before: a typo or a deleted template never breaks the org's creates. Such
 * a miss is logged, at most once a minute per org. A GPU template is a default for
 * creates with GPUs (`gpus`) only; for the others it is as if none were set.
 */
export async function resolveOrgDefaultTemplate<T extends DefaultTemplateRow>(
  orgId: string,
  name: string | null,
  lookup: (key: string) => Promise<T | null | undefined>,
  now: () => number = Date.now,
  gpus = false,
): Promise<T | null> {
  if (!name) return null;
  const row = await lookup(name);
  const visible = !!row && (row.orgId == null || row.orgId === orgId);
  if (row && visible && (row.state === 'ready' || row.state === 'building')) return gpus ? row : withoutGpuTemplate(row);
  const t = now();
  if (t - (orgDefaultWarnedAt.get(orgId) ?? -Infinity) >= ORG_DEFAULT_WARN_EVERY_MS) {
    orgDefaultWarnedAt.set(orgId, t);
    console.warn(`[default-template] org ${orgId}: its defaultTemplate ${JSON.stringify(name)} names no ready template `
      + `of its own or global (${!row ? 'none found' : !visible ? 'another org\'s' : `state ${row.state}`}); `
      + `using the environment default ${JSON.stringify(defaultTemplateName())}`);
  }
  return null;
}

/** Test seam: forget when each org's miss was last logged. */
export function __resetOrgDefaultTemplateWarnings(): void { orgDefaultWarnedAt.clear(); }
