// platinum.dev/changelog: what shipped, newest first, grouped by week. A typed list rather than a Markdown collection:
// entries are a title, two sentences and a link, so TypeScript checks every field and test/changelog.test.ts checks
// every link against the docs on disk, with no build step to add.
//
// Rules for an entry: only a change that is merged, promoted to prod and visible to users; never a
// change behind a flag or a private beta. One plain title, at most two short sentences, the PR numbers it came from,
// and the docs page that explains it when one exists. No hype words, no exclamation marks.

export type ChangeKind = 'New' | 'Improved' | 'Fixed';

export type Change = {
  /** The day it reached production, YYYY-MM-DD (the merge day on prod). */
  date: string;
  kind: ChangeKind;
  /** The product or area, as the docs name it. */
  area: string;
  /** Plain text; `backticks` mark code. */
  title: string;
  body: string;
  /** Pull requests on the Platinum repository. */
  prs: number[];
  /** Where to read more: a docs page (with an anchor) or a site page. */
  link?: { href: string; label: string };
};

export const CHANGES: Change[] = [
  {
    date: '2026-11-23', kind: 'New', area: 'Secrets', title: 'Placeholder secrets.',
    body: 'A sandbox\'s environment can hold a placeholder such as `OPENAI_API_KEY=pt_secret_…`. An unmodified client sends it, and the egress proxy swaps in the stored value on the way out.',
    prs: [3696], link: { href: '/docs/secrets#use-placeholder-mode', label: 'Use placeholder mode' },
  },
  {
    date: '2026-11-21', kind: 'New', area: 'Account', title: 'Referral links.',
    body: 'Share your link from the dashboard. You earn 10% of what a referred account pays for 12 months, up to $500 per account, paid out on request from $25.',
    prs: [3555], link: { href: '/docs/referrals', label: 'Referrals' },
  },
  {
    date: '2026-11-21', kind: 'Fixed', area: 'Templates', title: 'Template builds keep their cache to their organization.',
    body: 'Each organization\'s builds now use their own cache mounts, so a build cannot read another organization\'s cache.',
    prs: [3504], link: { href: '/docs/templates', label: 'Templates' },
  },
  {
    date: '2026-11-20', kind: 'New', area: 'Browsers', title: 'Saved browser profiles.',
    body: 'Save a browser\'s logins to a profile, then start new browsers from it already signed in. Profiles can be uploaded and downloaded.',
    prs: [3579], link: { href: '/docs/browsers#saved-profiles', label: 'Saved profiles' },
  },
  {
    date: '2026-11-20', kind: 'New', area: 'Agents', title: 'Browser tools in the MCP server.',
    body: 'An agent can create a browser, open and read pages, click, type and take screenshots without CDP or Playwright code. The server never puts the CDP URL in a tool result.',
    prs: [3578], link: { href: '/docs/browsers#drive-a-browser-from-an-ai-agent', label: 'Drive a browser from an agent' },
  },
  {
    date: '2026-11-20', kind: 'New', area: 'Python SDK', title: 'Agent framework integrations in platinum-sdk 0.8.0.',
    body: 'Run OpenAI Agents SDK, Deep Agents, Pydantic AI and Google ADK agents with their tools in a Platinum sandbox, not on your machine.',
    prs: [3612], link: { href: '/docs/sdk/openai-agents', label: 'OpenAI Agents SDK' },
  },
  {
    date: '2026-11-22', kind: 'Fixed', area: 'Browsers', title: 'A browser that stops answering restarts itself.',
    body: 'Chromium that exits is back within a few seconds; one that stops answering is restarted within about a minute. It reads unresponsive until then, and its profile is kept.',
    prs: [3569, 3667], link: { href: '/docs/browsers#when-a-browser-runs-out-of-memory', label: 'Browser statuses' },
  },
  {
    date: '2026-11-19', kind: 'Fixed', area: 'Webhooks', title: '`snapshot.created` and `snapshot.removed` fire.',
    body: 'Both events now arrive once per snapshot, including the snapshot a fork takes.',
    prs: [3553], link: { href: '/docs/webhooks#choose-events', label: 'Webhook events' },
  },
  {
    date: '2026-11-19', kind: 'Fixed', area: 'Templates', title: 'An image that cannot build says why.',
    body: 'An inline image that fails to build answers 422 with its build log, and a floating or untagged image answers 400. Both used to time out as a 502.',
    prs: [3496, 3552], link: { href: '/docs/templates', label: 'Templates' },
  },
  {
    date: '2026-11-18', kind: 'New', area: 'Site', title: 'The Platinum blog.',
    body: 'Engineering notes on sandboxes, storage and networking, with an RSS feed.',
    prs: [3587], link: { href: '/blog', label: 'Read the blog' },
  },
  {
    date: '2026-11-18', kind: 'Fixed', area: 'CLI', title: 'The CLI retries a 429.',
    body: '`pt` now backs off and retries a rate-limited request, as the SDKs do.',
    prs: [3554], link: { href: '/docs/cli', label: 'CLI' },
  },
  {
    date: '2026-11-16', kind: 'Fixed', area: 'Sandboxes', title: 'A fork keeps its source\'s timers and network policy.',
    body: 'A fork or clone now starts with the same lifecycle timers and network policy as the sandbox it came from.',
    prs: [3448], link: { href: '/docs/sandboxes#snapshot-and-fork', label: 'Snapshot and fork' },
  },
  {
    date: '2026-11-15', kind: 'New', area: 'Browsers', title: 'Platinum Browsers.',
    body: 'Headless Chromium in its own isolated sandbox, driven with Playwright or any CDP client over a private URL. Its profile stays on disk between runs.',
    prs: [3241], link: { href: '/docs/browsers', label: 'Browsers' },
  },
  {
    date: '2026-11-14', kind: 'New', area: 'Site', title: 'Brand and design system.',
    body: 'One page with the logo files, colours, type, components and the voxel set, with downloads.',
    prs: [3339], link: { href: '/design-system', label: 'Design system' },
  },
  {
    date: '2026-11-09', kind: 'New', area: 'Sandboxes', title: 'A timeline of what happened to a sandbox.',
    body: '`GET /v1/sandboxes/:id/events` lists failed starts and retries, memory that was not restored, disk pressure and resizes, newest first. Events are kept for about a week.',
    prs: [3164], link: { href: '/docs/sandboxes#events', label: 'Events' },
  },
  {
    date: '2026-11-09', kind: 'New', area: 'Self-hosting', title: 'Install Platinum with one command.',
    body: 'One command installs the control plane on Docker Compose. A single KVM machine can run the control plane and a sandbox host together.',
    prs: [3165, 3169], link: { href: '/docs/self-hosting/installation#install-with-one-command', label: 'Installation' },
  },
  {
    date: '2026-11-08', kind: 'Improved', area: 'Python SDK', title: 'The Python SDK retries refused requests.',
    body: 'A 429 or 503, and a 502 or 504 on a GET or DELETE, is retried up to 3 times with backoff, honoring `Retry-After`. `Platinum(retries=0)` turns it off.',
    prs: [3077], link: { href: '/docs/sdk/python', label: 'Python SDK' },
  },
  {
    date: '2026-10-30', kind: 'Improved', area: 'Status', title: 'Volumes on the status page.',
    body: 'The status page now measures create and resume with a volume, and volume create and fork.',
    prs: [2268], link: { href: '/status', label: 'Status' },
  },
  {
    date: '2026-10-29', kind: 'New', area: 'Networking', title: 'Residential exit IPs.',
    body: 'A sandbox can send its web traffic out through a residential IP instead of the datacenter address, for sites that block datacenter traffic. Billed per GiB, once your org has bought credits.',
    prs: [2254, 2258], link: { href: '/docs/networking#exit-through-a-residential-ip', label: 'Exit through a residential IP' },
  },
  {
    date: '2026-10-29', kind: 'Improved', area: 'Sandboxes', title: 'A stop says whether it saved memory.',
    body: 'Every stop answers `memory_saved`, as do the sandbox and its webhook, so you know whether the next start resumes the running processes.',
    prs: [2157], link: { href: '/docs/sandboxes#what-a-stop-saved', label: 'What a stop saved' },
  },
  {
    date: '2026-10-22', kind: 'New', area: 'Inference', title: 'Inference for every organization.',
    body: 'Open models over an OpenAI-compatible API, billed per token from the same credits as sandboxes, with zero data retention.',
    prs: [1858], link: { href: '/docs/inference', label: 'Inference' },
  },
  {
    date: '2026-10-21', kind: 'New', area: 'Inference', title: 'Inference in the dashboard.',
    body: 'A model catalog, a quickstart, a playground, and usage by model: requests, tokens and cost over 24 hours, 7 days or 30 days.',
    prs: [1838, 1841], link: { href: '/docs/inference', label: 'Inference' },
  },
];

const DAY = 86_400_000;
const utc = (day: string) => new Date(`${day}T00:00:00Z`);
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** The Monday that starts a day's week, YYYY-MM-DD (UTC). */
export function weekOf(day: string): string {
  const d = utc(day);
  return iso(new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * DAY));
}

export type ChangeWeek = { week: string; changes: Change[] };

const KIND_ORDER: Record<ChangeKind, number> = { New: 0, Improved: 1, Fixed: 2 };

/** The entries by week, newest week first; inside a week, new before improved before fixed, then newest first. */
export function changesByWeek(changes: readonly Change[] = CHANGES): ChangeWeek[] {
  const weeks = new Map<string, Change[]>();
  for (const c of changes) {
    const w = weekOf(c.date);
    weeks.set(w, [...(weeks.get(w) ?? []), c]);
  }
  return [...weeks.entries()]
    .sort(([a], [b]) => (a < b ? 1 : -1))
    .map(([week, list]) => ({
      week,
      changes: list.sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)),
    }));
}

/** "Nov 16 – 22, 2026" for the week that starts on a Monday; a week across months names both. */
export function weekLabel(week: string): string {
  const start = utc(week);
  const end = new Date(start.getTime() + 6 * DAY);
  const md = (d: Date, month: boolean) =>
    d.toLocaleDateString('en-US', { ...(month ? { month: 'short' } : {}), day: 'numeric', timeZone: 'UTC' });
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  return `${md(start, true)} – ${md(end, !sameMonth)}, ${end.getUTCFullYear()}`;
}

/** The newest entry's day: the page's lastmod. */
export const changelogUpdated = (changes: readonly Change[] = CHANGES) => changes.map((c) => c.date).sort().at(-1)!;

/** The llms.txt lines: one for the page. */
export const changelogLlmsLines = (origin: string): string[] => [
  '',
  '## Changelog',
  '',
  `- [Changelog](${origin}/changelog) — what shipped on Platinum, by week, newest first (updated ${changelogUpdated()})`,
];
