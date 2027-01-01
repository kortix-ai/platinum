// Live browser images (browsers.live_image, off by default everywhere). A live template is the
// headless template (image.ts BROWSER_TEMPLATE) derived with a capture env that names a class: its
// builder starts the CDP proxy and Chromium on the class's launch identity and is captured with
// both running (image.ts LIVE_SH), so a create resumes them instead of starting them. The guest
// decides at the restore whether that Chromium may serve the browser, and starts a fresh one when
// not; this module decides which creates are given a live template at all:
//
// - the create is in a class: headless, fingerprinted on the current headless template, and what
//   only Chromium's launch sets (the UA, --lang, --accept-lang, the proxy's switches) is the class's
//   byte for byte; no saved profile, restricted CDP, request signing, console events, extensions,
//   custom proxy, or managed proxy whose exit decides the fingerprint (liveEligible, liveClassOf). The default
//   fingerprint is in one (Linux, US: en-US). Everything else takes the regular template, as before.
// - the org has it on (config.ts browserLiveImageOn);
// - every ready host is Intel with RDRAND (hostQualifies): BoringSSL mixes RDRAND into every draw of
//   the browser process's random state there, which the image otherwise hands every clone alike
//   (image.ts LIVE_SH). Any other CPU is refused (no test can show a clone of it safe, only miss a
//   repeat; Prod's hosts are AMD EPYC), unless the org is granted any CPU (config.ts
//   browserLiveImageAnyCpuOn): then any ready host serves, and the create's env asks the guest to
//   reseed that state itself (LIVE_ANY_CPU_ENV, image.ts LIVE_RESEED), which it must do before the
//   live Chromium serves. The guest checks its own CPU the same way, for a host that joins between;
// - a live template of the class's current recipe is ready, at most browsers.live_image_max_age_hours
//   old, and its image is on a ready host (the seed baker captures it on each; placement puts a
//   create on a host that holds it first, scheduler.ts): never one only a cold boot serves. Of
//   those, the one the most hosts hold, so a new bake takes over once it is as widely captured as
//   the one before (not all at once, onto its first host).
//
// The home region's leader keeps one per class (keepLiveTemplates), only while the hosts qualify:
// derived when missing, again LIVE_REBAKE_LEAD_MS before the newest ages out, a refused bake tried
// again later and later; every live template that can no longer serve a create (too old, an older
// recipe, or the flag off everywhere) is deleted once it is an hour old and no sandbox uses it.

import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { and, desc, eq, inArray, isNull, like, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { hosts, templates } from '../db/schema';
import { K, browserLiveImageAnyCpuAnywhere, browserLiveImageAnyCpuOn, browserLiveImageAnywhere, browserLiveImageOn, cfgNumber } from '../config';
import { getAdminOrgId, type AuthCtx } from '../auth';
import { isHomeRegion } from '../cpRegion';
import {
  BROWSER_TEMPLATE, LAUNCH_FLAGS_ENV, LIVE_ANY_CPU_ENV, LIVE_CLASS_ENV, LIVE_ENV, LIVE_MAX_AGE_ENV, LIVE_NOW_ENV, type BrowserKind,
} from './image';
import { cpuFeaturesOf } from '../cpuFeatures';
import { fingerprintEnv, fingerprintFor } from './fingerprint';
import { launchFlags } from './proxy';

import { LIVE_TEMPLATE_PREFIX } from './liveTemplate';
export { LIVE_TEMPLATE_PREFIX };

/** The classes a live image is built for: the default fingerprint (Linux, US), on the managed proxy
 *  (its two switches) or on none. */
export const LIVE_CLASSES = ['us-en-managed', 'us-en-bare'] as const;
export type LiveClass = typeof LIVE_CLASSES[number];

/** What only Chromium's launch sets (image.ts FINGERPRINT_FLAGS, LAUNCH_FLAGS_ENV): a create belongs
 *  to a class when these are the class's, byte for byte. Screen, window and timezone are applied at
 *  the restore (guest/cdp-proxy.cjs liveApply, image.ts LIVE_ZONE). The guest compares the same four. */
export const LIVE_IDENTITY_KEYS = ['PT_BROWSER_UA', 'PT_BROWSER_LANG', 'PT_BROWSER_ACCEPT_LANG', LAUNCH_FLAGS_ENV] as const;

/** CPUID leaf 1 ECX bit 30: RDRAND, as the host offers its guests (hosts.metadata.cpuFeatures). */
const RDRAND = 1 << 30;

/** The next bake starts this long before the newest reaches its maximum age (or at half of it). */
export const LIVE_REBAKE_LEAD_MS = 60 * 60_000;
/** How long the hosts' CPUs are read once for. */
const FLEET_CACHE_MS = 60_000;
/** A live template that can no longer serve is deleted only once it is this old: one the operator
 *  path (or a check) just baked is never taken from under it. */
export const LIVE_RETIRE_MIN_AGE_MS = 60 * 60_000;
/** A refused bake is tried again after this, doubling with each refusal in a row, up to the max. */
const BAKE_RETRY_MS = 10 * 60_000, BAKE_RETRY_MAX_MS = 6 * 60 * 60_000;
/** With live images off everywhere, the keeper looks for live templates to delete this often. */
const OFF_CHECK_MS = 6 * 60 * 60_000;

/** The class's builder env besides PT_BROWSER_CAPTURE: its name and its launch identity, with a
 *  common screen and window that the restore replaces with the browser's. */
export function liveClassEnv(cls: LiveClass): Record<string, string> {
  const fp = fingerprintFor('live-image', { country: 'US' }), env = fingerprintEnv(fp);
  const managed = cls === 'us-en-managed' ? launchFlags(null, 'managed').join(' ') : '';
  return {
    [LIVE_CLASS_ENV]: cls,
    PT_BROWSER_UA: env.PT_BROWSER_UA, PT_BROWSER_LANG: env.PT_BROWSER_LANG, PT_BROWSER_ACCEPT_LANG: env.PT_BROWSER_ACCEPT_LANG,
    ...(managed ? { [LAUNCH_FLAGS_ENV]: managed } : {}),
    PT_BROWSER_SCREEN: `{0,0 1920x1080 workAreaTop=${fp.workArea.top} workAreaBottom=${fp.workArea.bottom}}`,
    PT_BROWSER_WINDOW: `1920,${1080 - fp.workArea.top - fp.workArea.bottom}`,
    PT_BROWSER_WINDOW_POS: `0,${fp.workArea.top}`,
  };
}

/** Everything a live template is made of: the headless template it is derived from (its name
 *  carries the image pin and that recipe, guest code included) and the capture env. */
export function liveRecipe(cls: LiveClass): { parent: string; capture_env: Record<string, string> } {
  return { parent: BROWSER_TEMPLATE, capture_env: { PT_BROWSER_CAPTURE: '1', ...liveClassEnv(cls) } };
}
/** The class's recipe, by hash: it names the class's templates. */
export const liveRecipeId = (cls: LiveClass): string =>
  `${cls}-${createHash('sha256').update(JSON.stringify(liveRecipe(cls))).digest('hex').slice(0, 8)}`;
/** A bake's template: the recipe, then the bake time (UTC, to the minute), which it carries. */
export function liveTemplateName(cls: LiveClass, bakedAt: Date): string {
  return `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-${bakedAt.toISOString().slice(0, 16).replace(/[-T:]/g, '')}`;
}

/** The class a create's env is in, or null: its launch identity is a class's byte for byte. */
export function liveClassOf(env: Record<string, string | undefined>): LiveClass | null {
  for (const cls of LIVE_CLASSES) {
    const c = liveClassEnv(cls);
    if (LIVE_IDENTITY_KEYS.every((k) => (env[k] ?? '') === (c[k] ?? ''))) return cls;
  }
  return null;
}

/** Whether a create may be given a live template at all, by what it asked for (the header). */
export function liveEligible(x: {
  kind: BrowserKind; current: boolean; fingerprinted: boolean; profile: boolean; restricted: boolean;
  webBotAuth: boolean; consoleEvents: boolean; extensions: boolean; proxy: 'managed' | 'custom' | null; quickProxy: boolean;
  /** solve_captchas, record, a viewport or camouflage wave 3: the guest the create starts differs from any live class. */
  guestSteps?: boolean;
}): boolean {
  // Extensions (extensionsGuest.ts) restart Chromium with their switches, so a live one has nothing
  // to give such a create: it takes the regular template. So does a create with guest steps of its
  // own (the CAPTCHA solver, the recorder, a viewport), which no live class was baked with.
  return x.kind === 'headless' && x.current && x.fingerprinted && !x.profile && !x.restricted && !x.webBotAuth
    && !x.consoleEvents && !x.extensions && !x.guestSteps && (x.proxy === null || (x.proxy === 'managed' && x.quickProxy));
}

/** /proc/cpuinfo's vendor_id for a host's CPU model (hosts.metadata.cpuModel); null when unknown. */
export function vendorOfCpuModel(model: unknown): string | null {
  if (typeof model !== 'string') return null;
  if (/\bAMD\b|EPYC|Ryzen/i.test(model)) return 'AuthenticAMD';
  if (/\bIntel\b|Xeon/i.test(model)) return 'GenuineIntel';
  return null;
}

/** Whether a live Chromium may serve on a host: Intel (its CPU model) offering its guests RDRAND
 *  (its reported CPUID). A host that reports either not at all does not qualify. */
export function hostQualifies(metadata: unknown): boolean {
  const ecx = cpuFeaturesOf(metadata)?.['0x1.0.ecx'];
  return vendorOfCpuModel((metadata as { cpuModel?: unknown } | null)?.cpuModel) === 'GenuineIntel'
    && typeof ecx === 'number' && (ecx & RDRAND) !== 0;
}

/** The template a create of this class uses, of the live templates given: of the ready ones of the
 *  class's current recipe, at most maxAgeMs old, whose image a ready host holds (`hosts`, how many
 *  do), the one the most hosts hold, the newest of those; null when none is. A cold boot of a live
 *  template is a regular start (6-7 s), so one no host holds never serves, and a new bake takes the
 *  creates over once it is captured on as many hosts as the one it replaces, not onto its first. */
export function pickLiveTemplate(
  rows: { id: string; name: string; state: string; createdAt: Date; hosts: number }[], cls: LiveClass, now: number, maxAgeMs: number,
): { id: string; name: string; createdAt: Date } | null {
  const prefix = `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-`;
  const fit = rows.filter((r) => r.state === 'ready' && r.hosts > 0 && r.name.startsWith(prefix) && now - r.createdAt.getTime() <= maxAgeMs)
    .sort((a, b) => b.hosts - a.hosts || b.createdAt.getTime() - a.createdAt.getTime());
  return fit[0] ?? null;
}

const maxAgeMs = () => Math.max(1, cfgNumber(K.BROWSERS_LIVE_IMAGE_MAX_AGE_HOURS) || 24) * 3_600_000;

let fleet: { at: number; qualify: boolean[] } | null = null;
/** Whether each ready host this control plane places on qualifies (hostQualifies). */
async function fleetQualifies(): Promise<boolean[]> {
  if (fleet && Date.now() - fleet.at < FLEET_CACHE_MS) return fleet.qualify;
  // The two facts it needs, not the whole metadata (dbEgress.guard.test.ts).
  const rows = await db.select({
    cpuModel: sql<unknown>`${hosts.metadata}->'cpuModel'`, ecx: sql<unknown>`${hosts.metadata}->'cpuFeatures'->'0x1.0.ecx'`,
  }).from(hosts).where(eq(hosts.state, 'ready'));
  fleet = { at: Date.now(), qualify: rows.map((r) => hostQualifies({ cpuModel: r.cpuModel, cpuFeatures: { '0x1.0.ecx': r.ecx } })) };
  return fleet.qualify;
}
/** There is a ready host, and every one qualifies or `anyCpu` (the any-CPU grant, whose guests reseed
 *  the image's random state themselves): live images can serve here at all. */
const fleetServes = async (anyCpu = false) => { const q = await fleetQualifies(); return q.length > 0 && (anyCpu || q.every(Boolean)); };
/** Tests: whether each ready host qualifies; null reads them again. */
export function __setFleetForTest(q: boolean[] | null): void { fleet = q ? { at: Number.MAX_SAFE_INTEGER / 2, qualify: q } : null; }

/**
 * The live template a create uses and the env it adds, or null for the regular template. `env` is
 * the create's (fingerprint and launch flags included); `eligible` is liveEligible's answer. Never
 * throws: a failed read is the regular template. With the flag off for the org, nothing is read.
 */
export async function liveTemplateFor(orgId: string, env: Record<string, string>, eligible: boolean):
  Promise<{ id: string; name: string; env: Record<string, string> } | null> {
  if (!eligible || !browserLiveImageOn(orgId)) return null;
  const cls = liveClassOf(env);
  if (!cls) return null;
  const anyCpu = browserLiveImageAnyCpuOn(orgId);
  try {
    if (!await fleetServes(anyCpu)) return null;
    const age = maxAgeMs();
    // How many ready hosts hold the template's image: their heartbeat lists the snapshot the seed
    // baker captured (seedBaker.ts stateful-<id>). The column is named with its table: in a select
    // list drizzle writes it bare, which inside this subquery would be the host's id.
    const held = sql<number>`(SELECT count(*)::int FROM ${hosts} h, jsonb_array_elements(COALESCE(h.metadata->'snapshotTemplates', '[]'::jsonb)) s
      WHERE h.state = 'ready' AND s->>'name' = 'stateful-' || ${sql.raw('"templates"."id"')})`;
    const rows = await db.select({ id: templates.id, name: templates.name, state: templates.state, createdAt: templates.createdAt, hosts: held })
      .from(templates).where(and(isNull(templates.orgId), eq(templates.state, 'ready'),
        like(templates.name, `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-%`)))
      .orderBy(desc(templates.createdAt)).limit(8);
    const t = pickLiveTemplate(rows, cls, Date.now(), age);
    if (!t) return null;
    return { id: t.id, name: t.name, env: {
      [LIVE_ENV]: '1', [LIVE_MAX_AGE_ENV]: String(Math.floor(age / 1000)), [LIVE_NOW_ENV]: String(Math.floor(Date.now() / 1000)),
      ...(anyCpu ? { [LIVE_ANY_CPU_ENV]: '1' } : {}),
    } };
  } catch (e) {
    console.warn(`[browsers] live image lookup failed; the regular template: ${(e as Error).message}`);
    return null;
  }
}

// ── the keeper ──────────────────────────────────────────────────────────────

/** One call of the real templates route, in-process, as `auth` (an admin). */
async function templatesRoute(auth: AuthCtx, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const { templatesRoute: route } = await import('../api/templates');
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  app.route('/', route);
  const res = await app.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const adminAuth = async (as?: AuthCtx): Promise<AuthCtx> =>
  ({ ...(as ?? { apiKeyId: null }), orgId: as?.orgId || await getAdminOrgId(), role: 'admin' });

/** The current headless template, ready: every live template is derived from it. */
async function parentTemplate(): Promise<{ id: string } | null> {
  const [t] = await db.select({ id: templates.id }).from(templates)
    .where(and(isNull(templates.orgId), eq(templates.name, BROWSER_TEMPLATE), eq(templates.state, 'ready')))
    .orderBy(desc(templates.createdAt)).limit(1);
  return t ?? null;
}

/** A new bake of the class (POST /v1/templates/:parent/derive, global). */
export async function bakeLiveTemplate(cls: LiveClass, as?: AuthCtx): Promise<{ status: number; body: any }> {
  const parent = await parentTemplate();
  if (!parent) return { status: 409, body: { error: `the headless template ${BROWSER_TEMPLATE} is not ready`, code: 'browser_template_unavailable' } };
  const name = liveTemplateName(cls, new Date());
  const r = await templatesRoute(await adminAuth(as), 'POST', `/${parent.id}/derive`, { global: true, name, capture_env: liveRecipe(cls).capture_env });
  if (r.status < 400) console.log(`[browsers] live template ${name} baked from ${BROWSER_TEMPLATE}`);
  return r;
}

/** The operator path (POST /v1/browsers/template {"live": class}): the class's newest live template
 *  of the current recipe, baked now when there is none, whatever the flag. */
export async function liveTemplateNow(cls: LiveClass, as?: AuthCtx): Promise<{ status: number; body: any }> {
  const [t] = await db.select({ id: templates.id, name: templates.name, state: templates.state, createdAt: templates.createdAt }).from(templates)
    .where(and(isNull(templates.orgId), inArray(templates.state, ['ready', 'building']), like(templates.name, `${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-%`)))
    .orderBy(desc(templates.createdAt)).limit(1);
  if (t) return { status: 200, body: { id: t.id, name: t.name, state: t.state, created_at: t.createdAt.toISOString(), recipe: liveRecipeId(cls) } };
  const r = await bakeLiveTemplate(cls, as);
  return r.status < 400 ? { status: 201, body: { ...r.body, recipe: liveRecipeId(cls) } } : r;
}

/** Refused bakes in a row, per class, in this process: the next waits (bakeWaitMs). */
const refusedBakes = new Map<LiveClass, { count: number; at: number }>();
export const bakeWaitMs = (refusals: number): number => Math.min(BAKE_RETRY_MS * 2 ** Math.max(0, refusals - 1), BAKE_RETRY_MAX_MS);
let offCheckedAt = 0;
/** Tests: forget the refused bakes and the last off-everywhere look. */
export function __resetKeeperForTest(): void { refusedBakes.clear(); offCheckedAt = 0; }

/**
 * One pass of the home region's keeper (service.ts ensureBrowserTemplates). While any org has live
 * images on and every ready host qualifies, or some such org is granted any CPU (otherwise no bake,
 * and no capture on every host, where none could serve: Prod's AMD hosts), each class has a live template of its current recipe that is young
 * enough, baked again LIVE_REBAKE_LEAD_MS (at most half the maximum age) before the newest ages out;
 * a refused bake waits bakeWaitMs before the next. Every live template that can no longer serve a
 * create and is LIVE_RETIRE_MIN_AGE_MS old is deleted, which the templates route refuses while a
 * sandbox uses it (retried on the next pass). Off everywhere: only the deletes, looked for at boot
 * and every OFF_CHECK_MS.
 */
export async function keepLiveTemplates(as?: AuthCtx): Promise<void> {
  if (!isHomeRegion()) return;
  const on = browserLiveImageAnywhere();
  if (!on) {
    if (offCheckedAt && Date.now() - offCheckedAt < OFF_CHECK_MS) return;
    offCheckedAt = Date.now();
  } else offCheckedAt = 0;
  const rows = await db.select({ id: templates.id, name: templates.name, state: templates.state, createdAt: templates.createdAt })
    .from(templates).where(and(isNull(templates.orgId), inArray(templates.state, ['ready', 'building']), like(templates.name, `${LIVE_TEMPLATE_PREFIX}%`)));
  if (!on && !rows.length) return;
  const now = Date.now(), age = maxAgeMs(), lead = Math.min(LIVE_REBAKE_LEAD_MS, age / 2);
  const keep = new Set<string>();
  if (on) {
    const serves = await fleetServes(browserLiveImageAnyCpuAnywhere());
    for (const cls of LIVE_CLASSES) {
      const mine = rows.filter((r) => r.name.startsWith(`${LIVE_TEMPLATE_PREFIX}${liveRecipeId(cls)}-`))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      // The newest serves (or will, once hosts hold it) and the one before it until it ages out.
      for (const r of mine) if (now - r.createdAt.getTime() <= age) keep.add(r.id);
      if (!serves || (mine[0] && now - mine[0].createdAt.getTime() < age - lead)) continue;
      const refused = refusedBakes.get(cls);
      if (refused && now - refused.at < bakeWaitMs(refused.count)) continue;
      const r = await bakeLiveTemplate(cls, as).catch((e) => ({ status: 500, body: { error: (e as Error).message } }));
      if (r.status < 400) { refusedBakes.delete(cls); continue; }
      // The headless template is still being built (a deploy that changed it): not a refusal.
      if (r.body?.code === 'browser_template_unavailable') continue;
      const count = (refused?.count ?? 0) + 1;
      refusedBakes.set(cls, { count, at: now });
      console.warn(`[browsers] live template ${cls}: bake refused (${r.status}: ${String(r.body?.error ?? '').slice(0, 200)}); `
        + `the next in ${Math.round(bakeWaitMs(count) / 60_000)} min`);
    }
  }
  const retire = rows.filter((r) => !keep.has(r.id) && r.state === 'ready' && now - r.createdAt.getTime() >= LIVE_RETIRE_MIN_AGE_MS);
  const auth = retire.length ? await adminAuth(as) : null;
  for (const r of retire) {
    const d = await templatesRoute(auth!, 'DELETE', `/${r.id}`).catch((e) => ({ status: 500, body: { error: (e as Error).message } }));
    if (d.status < 400) console.log(`[browsers] live template ${r.name} retired`);
    else if (d.status !== 409) console.warn(`[browsers] live template ${r.name}: delete refused (${d.status}: ${String(d.body?.error ?? '').slice(0, 200)})`);
  }
}
