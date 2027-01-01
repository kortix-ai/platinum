// The platform rung (limits.org_overrides[org].browserPlatformAuto, off unless granted): a browser whose platform a site
// refuses switches it for that site, and the org remembers per host the platform that passed.
//
// Measured on Dev, 2026-12-07 (managed US exits, Yelp and Edina Realty, the page's own scripts the judge):
//   - DataDome's device check bans a Windows or macOS browser outright after it runs (t=bv, no CAPTCHA): 18 of 19
//     Windows and 2 of 2 macOS on Yelp, whatever the GPU and fonts said. Linux got its slider (12 of 15), which the
//     slide rung passes. A Windows browser given the Linux identity alone (fonts and screen left Windows') got the slider
//     too, so the identity is what decides;
//   - a Cloudflare rule some sites run refuses a Linux desktop's user agent ("Page blocked ... looks like an automated
//     program", 403): Edina Realty refused Linux 2 of 2 and served a Linux browser given the Windows identity 2 of 2.
//
// The guest's agent (guest/captcha-agent.cjs platformRung) sees those refusals and switches the browser's identity
// (the user agent and its client hints, navigator.platform, the WebGL GPU, the speech voices) to the other platform's,
// which this file draws at the create from the browser's own seed (`alt`), so the switch needs no call; the CDP proxy
// puts it on without restarting Chromium (cdp-proxy.cjs PERSONA_FILE), and the page is loaded again. The page after a
// switch is reported (POST /v1/browser-captcha/platform), and a pass is kept per org and host for PLATFORM_TTL_MS:
// the org's next browsers get the map (`hosts`) and take the platform that passed at their first page of that host.
// Never across orgs. Never for a browser from a saved profile (its platform is its account's identity) or one given
// saved logins; an explicit platform on a create is switched only because the org has the grant.

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { EXIT_SESSION_STATE_PREFIX } from '../residentialGrants';
import type { Fingerprint, Platform } from './fingerprint';

/** The platforms a switch goes to: Linux (the guest's own) for DataDome, Windows for the Linux-UA rule. */
export const PLATFORM_AUTO_TARGETS: readonly Platform[] = ['linux', 'windows'];
/** The identity a switch replaces (guest/captcha-agent.cjs IDENTITY_FIELDS: the same list). */
export const IDENTITY_FIELDS = ['platform', 'userAgent', 'uaMetadata', 'navigatorPlatform', 'webgl', 'voices'] as const;
export type Identity = Partial<Pick<Fingerprint, (typeof IDENTITY_FIELDS)[number]>>;
/** How long a host's platform that passed is kept for the org. */
export const PLATFORM_TTL_MS = 24 * 60 * 60_000;
/** Hosts kept per org at most: the newest passes. */
export const PLATFORM_MAX_HOSTS = 200;

/** A fingerprint's identity fields. Pure. */
export function identityOf(fp: Fingerprint): Identity {
  const out: Record<string, unknown> = {};
  for (const k of IDENTITY_FIELDS) if ((fp as Record<string, unknown>)[k] !== undefined) out[k] = (fp as Record<string, unknown>)[k];
  return out as Identity;
}

/** The other targets' identities for a browser presenting `current`, each drawn by `draw` (the browser's own seed and
 *  kind: service.ts drawFingerprint). Pure. */
export function altIdentities(current: Platform, draw: (p: Platform) => Fingerprint): Partial<Record<Platform, Identity>> {
  const out: Partial<Record<Platform, Identity>> = {};
  for (const p of PLATFORM_AUTO_TARGETS) if (p !== current) out[p] = identityOf(draw(p));
  return out;
}

// ── the org's memory ────────────────────────────────────────────────────────

type HostEntry = { platform: Platform; until: number };
/** One row per org (region_state, pruned with the exit session records when idle). Names no org. */
export function platformStateKey(orgId: string): string {
  return `${EXIT_SESSION_STATE_PREFIX}platform.${createHash('sha256').update(orgId).digest('hex').slice(0, 32)}`;
}

/** The hosts a stored row keeps for this org now: host → platform, expired and malformed ones left out. Pure. */
export function parseHosts(v: unknown, orgId: string, now: number): Record<string, HostEntry> {
  const o = (typeof v === 'string' ? (() => { try { return JSON.parse(v); } catch { return null; } })() : v) as Record<string, unknown> | null;
  if (!o || o.orgId !== orgId || !o.hosts || typeof o.hosts !== 'object') return {};
  const out: Record<string, HostEntry> = {};
  for (const [host, e] of Object.entries(o.hosts as Record<string, unknown>)) {
    const x = e as { platform?: unknown; until?: unknown } | null;
    if (!x || !PLATFORM_AUTO_TARGETS.includes(x.platform as Platform) || typeof x.until !== 'number' || !(x.until > now)) continue;
    if (!/^[a-z0-9.-]{1,253}$/.test(host)) continue;
    out[host] = { platform: x.platform as Platform, until: x.until };
  }
  return out;
}

/** The org's remembered hosts, for the agent's config: host → platform. */
export async function rememberedHosts(orgId: string, now = Date.now()): Promise<Record<string, Platform>> {
  const rows = await db.execute(sql`SELECT value FROM region_state WHERE key = ${platformStateKey(orgId)}`) as unknown as Array<{ value: unknown }>;
  return Object.fromEntries(Object.entries(parseHosts(rows[0]?.value, orgId, now)).map(([h, e]) => [h, e.platform]));
}

/** The next row after one report: a pass keeps the host's platform for PLATFORM_TTL_MS (newest PLATFORM_MAX_HOSTS
 *  kept); a refusal of the platform the host is remembered for forgets it. Pure. */
export function nextHosts(hosts: Record<string, HostEntry>, host: string, platform: Platform, ok: boolean, now: number): Record<string, HostEntry> {
  const out = { ...hosts };
  if (ok) out[host] = { platform, until: now + PLATFORM_TTL_MS };
  else if (out[host]?.platform === platform) delete out[host];
  const keys = Object.keys(out);
  if (keys.length > PLATFORM_MAX_HOSTS) {
    for (const k of keys.sort((a, b) => out[a]!.until - out[b]!.until).slice(0, keys.length - PLATFORM_MAX_HOSTS)) delete out[k];
  }
  return out;
}

/** One report of the page after a switch, kept in the org's row (read and written in one transaction). */
export async function rememberPlatform(orgId: string, host: string, platform: Platform, ok: boolean, now = Date.now()): Promise<void> {
  const key = platformStateKey(orgId);
  await db.transaction(async (tx) => {
    // The row first (an org's first two reports at once: the second waits on the first's row, not on nothing), then
    // read and written under its lock.
    await tx.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at) VALUES (${key}, '{}'::jsonb, 'browsers-platform-auto', now())
      ON CONFLICT (key) DO NOTHING`);
    const rows = await tx.execute(sql`SELECT value FROM region_state WHERE key = ${key} FOR UPDATE`) as unknown as Array<{ value: unknown }>;
    const hosts = nextHosts(parseHosts(rows[0]?.value, orgId, now), host, platform, ok, now);
    const value = JSON.stringify({ orgId, hosts });
    await tx.execute(sql`
      INSERT INTO region_state (key, value, updated_by, updated_at)
      VALUES (${key}, ${value}::jsonb, 'browsers-platform-auto', now())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
  });
}

/** POST /v1/browser-captcha/platform: the page after a switch. */
export const PlatformResultBody = z.object({
  url: z.string().max(4096).refine((u) => /^https?:\/\/[^\s]+$/.test(u), 'url must be an http(s) URL'),
  platform: z.enum(['linux', 'windows']),
  ok: z.boolean(),
  signal: z.enum(['datadome_device_ban', 'cloudflare_ua_block', 'remembered']).optional(),
});

/** The agent's config for the rung: the platform the browser presents, the other targets' identities and the org's
 *  remembered hosts. */
export type PlatformAutoConfig = { platform: Platform; alt: Partial<Record<Platform, Identity>>; hosts: Record<string, Platform> };
export async function platformAutoConfig(orgId: string, current: Platform, draw: (p: Platform) => Fingerprint): Promise<PlatformAutoConfig> {
  return { platform: current, alt: altIdentities(current, draw), hosts: await rememberedHosts(orgId).catch(() => ({})) };
}
