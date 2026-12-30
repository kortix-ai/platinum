// Pull request previews: what GET /v1/apps/:id/previews says (apps/api/src/api/appPreviews.ts), and how the Previews tab
// reads it (app/dashboard/_apps/previews-page.tsx). No React, no fetch, like lib/apps.ts (test/app-previews.test.tsx).

import {
  appsHref, deploymentState, envChanged, ERROR_TITLE, errorOf, extraUrls, fmtMem, isActive, isAsleep, portNameProblem, portUrl, repoName, runtimePatch, runtimeRows, shortSha,
  type AccessMode, type App, type Deployment, type EnvMask, type EnvRow, type StepStatus, type Tone,
} from './apps';

/** A pull request that has a preview, waits for one, or has none since that was deleted (`held`). */
export type PullRequest = {
  number: number; url: string; title: string | null; author: string | null; branch: string | null; sha: string | null; updated_at: string | null;
  /** The app that is its preview: the commit its address serves, and its newest deployment. */
  preview: { id: string; slug: string; url: string; state: string; health: string; live_sha: string | null; deployment: Deployment | null } | null;
  /** Its newest commit is not deployed yet. `message` says why, in words to be shown as they are. */
  waits: { code: string; message: string; until: string | null } | null;
  held: boolean;
};
export type Previews = {
  enabled: boolean;
  /** Turned on for another repository or connection than the app is built from now, or for a connection that is gone. */
  paused_by: 'moved' | 'disconnected' | null;
  runtime_env: EnvMask; build_env: EnvMask;
  /** Variables, by name, that the app has and its previews are not given. */
  missing: { runtime_env: string[]; build_env: string[] };
  estimate: { cpu: number; ram_mb: number; disk_gb: number; running_usd_per_hour: number; asleep_usd_per_day: number; build_usd_per_minute: number; note: string };
  /** `at_once` is 0 when there is no room for one of the app's size. */
  limits: { at_once: number; organization_at_once: number; deploys_per_day: number; build_minutes_per_day: number; minutes_per_build: number; sleep_after_minutes: number; keep_days: number };
  /** `pull_requests` are the first 200 of them. */
  total: number; pull_requests: PullRequest[];
};

/** The repository that an app is built from, as `owner/name`. */
export const repoOf = (a: App): string => (a.source?.kind === 'git' ? repoName(a.source.repo) : '');

/* ── one pull request ─────────────────────────────────────────────────────── */

export const PREVIEW_GROUPS = ['Failed', 'Up', 'Waiting', 'Held'] as const;
export type PreviewState = {
  group: (typeof PREVIEW_GROUPS)[number]; icon: StepStatus | 'asleep' | 'unhealthy' | 'waiting' | 'held'; label: string;
  /** What went wrong, or what it waits for, and how bad that is. */
  why?: { text: string; tone: Tone };
};
/** It waits for others that came before, not for a limit. */
const inLine = (code: string) => code === 'turn' || code === 'at_work' || code === 'all_at_work';

export function previewState({ preview: p, waits }: PullRequest): PreviewState {
  const d = p?.deployment, busy = isActive(d?.status), live = d?.status === 'live', turn = !!waits && inLine(waits.code), tone = waits && !turn ? 'warn' : 'neutral';
  // Behind the first in line each waits for its turn, which "In line" says.
  if (waits && !busy && !live) return { group: 'Waiting', icon: 'waiting', label: turn ? 'In line' : 'Waiting', ...(waits.code === 'turn' ? {} : { why: { text: waits.message, tone } }) };
  if (!p || !d) return { group: 'Held', icon: 'held', label: p ? 'Not deployed' : 'Deleted' };
  if (d.status === 'failed') {
    const e = errorOf(d);
    return { group: 'Failed', icon: 'failed', label: 'Failed', why: { text: ERROR_TITLE[e?.code ?? ''] ?? e?.message ?? 'It failed', tone: 'danger' } };
  }
  const word = deploymentState(d).label, cancelled = !busy && !live;
  if (cancelled && !p.live_sha) return { group: 'Held', icon: 'skipped', label: word };
  const text = waits ? (turn ? 'A new deploy is in line' : waits.message) : cancelled ? 'A newer deploy was cancelled' : null;
  const up = (icon: PreviewState['icon'], label: string): PreviewState => ({ group: 'Up', icon, label, ...(text ? { why: { text, tone } } : {}) });
  if (busy) return up(d.status === 'queued' ? 'pending' : 'running', word);
  if (isAsleep(p)) return up('asleep', 'Asleep');
  return p.state === 'degraded' || p.health === 'unhealthy' ? up('unhealthy', 'Unhealthy') : up('done', 'Live');
}
/** Something changes within seconds: one is deployed, or is next. Behind one that waits for a limit nothing moves. */
export const previewsMove = ({ pull_requests: all }: Previews): boolean =>
  all.some((p) => isActive(p.preview?.deployment?.status)) || (all.some((p) => p.waits) && all.every((p) => !p.waits || inLine(p.waits.code)));

export const pullTitle = (p: PullRequest) => p.title || `Pull request ${p.number}`;
export const pullAbout = ({ branch, sha, author }: PullRequest) => [branch && sha ? `${branch} at ${shortSha(sha)}` : branch, author].filter(Boolean).join(', ');
/** The pull request that an app is a preview of, on GitHub. */
export const pullUrl = (a: App): string | null => (a.preview_of && repoOf(a) ? `https://github.com/${repoOf(a)}/pull/${a.preview_of.pull_request}` : null);
/** The other addresses of a preview (lib/apps.ts extraUrls): it has the ports of its app, but for one whose name does not fit behind its own longer one. */
export const previewUrls = (of: App, p: NonNullable<PullRequest['preview']>): ReturnType<typeof extraUrls> => extraUrls(of).filter(([name]) => !portNameProblem(name, p.slug)).map(([name]) => [name, portUrl(p, name)]);
/** The number as people type it, `#` and all. */
export const pullNumber = (v: string): number | null => (/^#?[1-9]\d{0,8}$/.test(v.trim()) ? Number(v.trim().replace('#', '')) : null);
/** The list with what became of one of its pull requests. One it lacks comes with the next read, at its place. */
export const withPull = (d: Previews | undefined, p: PullRequest): Previews | undefined => d && { ...d, pull_requests: d.pull_requests.map((x) => (x.number === p.number ? p : x)) };

/* ── cost ─────────────────────────────────────────────────────────────────── */

/** What the estimate takes one pull request to need. */
export const PULL_NEEDS = { hours: 4, minutes: 15, days: 3 };
export function pullCost({ running_usd_per_hour: awake, build_usd_per_minute: build, asleep_usd_per_day: asleep }: Previews['estimate']): string {
  const v = awake * PULL_NEEDS.hours + build * PULL_NEEDS.minutes + asleep * PULL_NEEDS.days;
  return v > 0 && v < 0.01 ? 'under $0.01' : `$${v.toFixed(2)}`;
}

/* ── setup ────────────────────────────────────────────────────────────────── */

/** What stands in the way of previews. `paused`: they were turned on, and there are none. `off`: they cannot be turned on. */
export type Blocked = { title: string; text: string; paused: boolean; off: boolean; link?: { label: string; href: string; github?: boolean } };
export function previewsBlocked(a: App, d: Previews): Blocked | null {
  const repo = repoOf(a), settings = { label: 'Settings', href: appsHref({ page: 'app', id: a.id, tab: 'settings' }) };
  const paused = d.enabled || !!d.paused_by, title = paused ? 'Previews are paused' : 'Previews need the GitHub App';
  if (d.paused_by === 'disconnected') return { title, paused, off: true, text: 'The GitHub connection they came through was removed. Choose another one in Settings.', link: settings };
  // What GitHub says of the repository now. When it said nothing ('unknown'), neither does the page.
  if (a.github_access?.pull_requests === 'no') {
    const approve = a.github_access.approve_url;
    return approve ? { title, paused, off: true, text: `The GitHub App waits for a permission on ${repo}.`, link: { label: 'Approve on GitHub', href: approve, github: true } }
      : { title, paused, off: true, text: `The GitHub App has no access to the pull requests of ${repo}.`, link: { label: 'GitHub accounts', href: appsHref({ page: 'github' }), github: true } };
  }
  if (a.access_mode === 'none') return { title: 'This app has no address', paused: false, off: true, text: 'A preview is there to be looked at. Give the app an address first.', link: settings };
  if (!d.limits.at_once) return { title: 'This app is too large for previews', paused: false, off: true, text: `It has ${previewSize(d.estimate)}. Previews can take half of the organization’s pool, each with room for two VMs.`, link: settings };
  return d.paused_by ? { title, paused, off: false, text: `The app is built from another repository or connection since. Turn them on again for ${repo}.` } : null;
}
export const previewSize = (e: Previews['estimate']) => `${e.cpu} vCPU, ${fmtMem(e.ram_mb)}`;
export const OPENED_BY: Record<AccessMode, string> = { public: 'Anyone', password: 'Whoever has the app’s password', token: 'Whoever has the app’s token', none: 'Nobody' };
/** Who gets no preview, and what of the app is not in one. */
export const leftOut = (a: App, domains: number): string =>
  ['Forks', Object.keys(a.volumes ?? {}).length > 0 && 'volumes', !!a.release_cmd?.length && 'the release command', domains > 0 && 'custom domains'].filter(Boolean).join(', ');

/** The setup while it is edited, and what it started from. `on`: null while the switch is as it was. */
export type PreviewsDraft = { from: Previews; on: boolean | null; run: EnvRow[]; build: EnvRow[] };
export const previewsDraft = (from: Previews): PreviewsDraft => ({ from, on: null, run: runtimeRows(from.runtime_env), build: runtimeRows(from.build_env) });
/** What the API is sent as the app's `previews`: only what changed. */
export function previewsPatch({ from, on, run, build }: PreviewsDraft) {
  const was = previewsDraft(from);
  return {
    ...(on === null ? {} : { enabled: on }), ...(envChanged(run, was.run) ? { runtime_env: runtimePatch(from.runtime_env, run) } : {}),
    ...(envChanged(build, was.build) ? { build_env: runtimePatch(from.build_env, build) } : {}),
  };
}
/** What is shown after a save until the next read: the API answers with the app, which leaves its previews out. */
export function withSetup(d: Previews | undefined, { on, run, build }: PreviewsDraft): Previews | undefined {
  const mask = (rows: EnvRow[]): EnvMask => Object.fromEntries(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.secret ? { secret: true } : { value: r.value }]));
  return d && { ...d, enabled: on ?? d.enabled, paused_by: on === null ? d.paused_by : null, runtime_env: mask(run), build_env: mask(build) };
}
