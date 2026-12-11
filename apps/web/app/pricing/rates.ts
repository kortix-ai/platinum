// Platinum's list rates, one typed list for /pricing: its rate cards, its full table, its worked examples and its
// Offer JSON-LD. Every price is docs/billing.md's "What is billed" table (the meter's defaults in
// apps/api/src/config.ts pricing.*); test/pricing-page.test.ts fails when a row here and the docs disagree.

export const HOURS_PER_MONTH = 730; // docs/billing.md: "A month is 730 hours."

export const RATE = {
  vcpuHour: 0.0324,
  ramGibHour: 0.0108,
  diskGbHour: 0.000072,
  diskGbMonth: 0.0526,
  archivedDiskGbMonth: 0.0263,
  snapshotGibMonth: 0.0526,
  volumeGibMonth: 0.0599,
  egressGib: 0.04,
  residentialGib: 8,
  buildMinute: 0.0018,
} as const;

/** One row of the full table. `billing` is the meter's name and price exactly as docs/billing.md writes them. */
export type Meter = { group: string; name: string; price: string; measures: string; billing: { meter: string; price: string } };

export const METERS: Meter[] = [
  { group: 'Sandboxes', name: 'vCPU', price: '$0.0324 per vCPU-hour', measures: 'The vCPUs of a running sandbox, per second.', billing: { meter: 'vCPU', price: '$0.0324 per vCPU-hour' } },
  { group: 'Sandboxes', name: 'RAM', price: '$0.0108 per GiB-hour', measures: 'The RAM of a running sandbox, per second.', billing: { meter: 'RAM', price: '$0.0108 per GiB-hour' } },
  { group: 'Sandboxes', name: 'Disk', price: '$0.0526 per GB-month', measures: 'The disk size you set, while the sandbox is running or stopped.', billing: { meter: 'Disk', price: '$0.000072 per GB-hour ($0.0526 per GB-month)' } },
  { group: 'Sandboxes', name: 'Archived disk', price: '$0.0263 per GB-month', measures: 'The disk of an archived sandbox: half the disk rate.', billing: { meter: 'Archived disk', price: '$0.000036 per GB-hour ($0.0263 per GB-month)' } },
  { group: 'Sandboxes', name: 'Snapshots', price: '$0.0526 per GiB-month', measures: 'The data each snapshot you take holds on disk.', billing: { meter: 'Snapshots', price: '$0.000072 per GiB-hour ($0.0526 per GiB-month)' } },
  { group: 'Storage', name: 'Volumes', price: '$0.0599 per GiB-month', measures: 'The compressed unique data each volume stores.', billing: { meter: 'Volumes', price: '$0.000082 per GiB-hour ($0.0599 per GiB-month)' } },
  { group: 'Network', name: 'Egress', price: '$0.04 per GiB', measures: 'The data a sandbox sends to the internet.', billing: { meter: 'Egress', price: '$0.04 per GiB' } },
  { group: 'Network', name: 'Residential proxy', price: '$8 per GiB', measures: 'Traffic through the residential proxy, both directions, on top of egress.', billing: { meter: 'Residential proxy', price: '$8 per GiB' } },
  { group: 'Builds', name: 'Template builds', price: '$0.0018 per build-minute', measures: 'The run time of each template build, per second.', billing: { meter: 'Template builds', price: '$0.0018 per build-minute' } },
  { group: 'AI Gateway', name: 'Tokens', price: 'Per model', measures: 'The tokens of each request, at one fixed price per model.', billing: { meter: 'AI Gateway', price: 'per model' } },
];

/** A running sandbox's hourly price: vCPU and RAM (disk is billed per month, running or stopped). */
export const computeHour = (vcpu: number, ramGib: number) => vcpu * RATE.vcpuHour + ramGib * RATE.ramGibHour;

/** One sandbox kept all month: compute for the hours it runs, plus its disk for the whole month (running or stopped). */
export const sandboxMonth = (vcpu: number, ramGib: number, diskGb: number, hours: number) =>
  computeHour(vcpu, ramGib) * hours + diskGb * RATE.diskGbMonth;

/** Sandboxes deleted after they run: compute and disk for the running hours only. */
export const ephemeral = (vcpu: number, ramGib: number, diskGb: number, hours: number) =>
  (computeHour(vcpu, ramGib) + diskGb * RATE.diskGbHour) * hours;

export type Example = { title: string; shape: string; usage: string; month: number };

/** Worked examples, computed from the rates above so they can never drift from them. */
export const EXAMPLES: Example[] = [
  {
    title: 'An always-on agent',
    shape: '2 vCPU · 4 GiB · 10 GB',
    usage: 'Running 24/7, 730 hours',
    month: sandboxMonth(2, 4, 10, HOURS_PER_MONTH),
  },
  {
    title: 'A coding agent on a workday',
    shape: '2 vCPU · 4 GiB · 10 GB',
    usage: '8 hours a day, 22 days; stopped the rest of the time',
    month: sandboxMonth(2, 4, 10, 8 * 22),
  },
  {
    title: 'A code interpreter',
    shape: '1 vCPU · 2 GiB · 5 GB',
    usage: '1,000 runs a day of 30 seconds each for 30 days, deleted after each run',
    month: ephemeral(1, 2, 5, (1000 * 30 * 30) / 3600),
  },
  {
    title: 'An eval fleet',
    shape: '50 sandboxes · 4 vCPU · 8 GiB · 20 GB',
    usage: '40 hours each, deleted after the run',
    month: 50 * ephemeral(4, 8, 20, 40),
  },
];

export const usd = (n: number) => (n >= 1000 ? `$${n.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : `$${n.toFixed(2)}`);

/**
 * Self-hosting arithmetic for one rented bare-metal host. The server is a Hetzner AX162-R (AMD EPYC 9454P, 48 cores /
 * 96 threads, 256 GB RAM, 2 × 1.92 TB NVMe); third-party listings put it at about €199–244 a month before VAT plus a
 * one-time setup fee (looked up 2026-12-10; check hetzner.com for today's price). Capacity follows the host defaults in
 * docs/self-hosting/hardware.md: the installer turns SMT off, so the host reports its 48 physical cores; it offers 5 vCPUs
 * per core, and new sandboxes stop once allocated RAM reaches 80% of the host's, so RAM, not CPU, decides how many fit.
 */
export const SELF_HOST = {
  server: 'AMD EPYC 9454P · 48 cores · 256 GB RAM · 2 × 1.92 TB NVMe',
  rentEurMonth: [199, 244] as const,
  buyUsdFrom: [12000, 15000] as const, // Dell PowerEdge R6615 list "starting at" prices, before CPU and RAM upgrades
  cores: 48, // SMT off: the host reports physical cores
  ramGb: 256,
  ramAllocShare: 0.8,
  vcpuPerCore: 5,
};
/** How many 2 vCPU / 4 GiB sandboxes one such host runs at once (RAM-bound), and what they cost 24/7 on Platinum Cloud. */
export const SELF_HOST_FIT = Math.floor((SELF_HOST.ramGb * SELF_HOST.ramAllocShare) / 4);
export const SELF_HOST_CLOUD_EQUIV = SELF_HOST_FIT * sandboxMonth(2, 4, 10, HOURS_PER_MONTH);
/** The host's rent, in always-on 2 vCPU / 4 GiB sandboxes on Platinum Cloud (using the top of the range, €1 ≈ $1.1). */
export const SELF_HOST_BREAKEVEN = Math.ceil((SELF_HOST.rentEurMonth[1] * 1.1) / sandboxMonth(2, 4, 10, HOURS_PER_MONTH));

/** The AI Gateway's public models (apps/api/src/inferenceModels.ts; private and prototype models are not listed). $ per 1M tokens. */
export const MODELS = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', context: '1M', input: 0.3, cached: 0.006, output: 1.2 },
  { id: 'ergo-1.0', name: 'Amazon Ergo', context: '1M', input: 1.5, cached: 0.04, output: 3.75 },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', context: '1M', input: 0.15, cached: 0.03, output: 0.5 },
] as const;

/**
 * CI/CD runner sizes (apps/api/src/runners/labels.ts sizeFor: 4 GiB RAM per vCPU, disk = image + free space + reserve)
 * and GitHub's hosted Linux price per minute for the same vCPU count (HOSTED_PRICE_PER_MIN). A runner bills as an
 * ordinary sandbox of its size, per second, with no minimum.
 */
export const RUNNERS = [
  { vcpu: 2, diskGb: 30, github: 0.006 },
  { vcpu: 4, diskGb: 45, github: 0.012 },
  { vcpu: 8, diskGb: 74, github: 0.022 },
  { vcpu: 16, diskGb: 133, github: 0.042 },
  { vcpu: 32, diskGb: 173, github: 0.082 },
].map((r) => ({ ...r, ramGib: r.vcpu * 4, perMinute: (r.vcpu * RATE.vcpuHour + r.vcpu * 4 * RATE.ramGibHour + r.diskGb * RATE.diskGbHour) / 60 }));

/**
 * A browser is a sandbox of a fixed size (docs/browsers.md: 2 vCPU, 2048 MB memory, 10 GB disk) and bills as one:
 * compute and memory while it runs, its disk until it is deleted, so a paused browser bills only its disk.
 */
export const BROWSER = { vcpu: 2, ramGib: 2, diskGb: 10 } as const;
export const BROWSER_HOUR = computeHour(BROWSER.vcpu, BROWSER.ramGib) + BROWSER.diskGb * RATE.diskGbHour;
export const BROWSER_PAUSED_MONTH = BROWSER.diskGb * RATE.diskGbMonth;

/** Browsers: $ per successful CAPTCHA solve, by type (docs/browsers-captcha.md; config pricing.captcha_solve_micros). */
export const CAPTCHA = [
  { type: 'reCAPTCHA v2', price: 0.0008 },
  { type: 'reCAPTCHA v2 Enterprise', price: 0.001 },
  { type: 'reCAPTCHA v3', price: 0.001 },
  { type: 'reCAPTCHA v3 Enterprise', price: 0.003 },
  { type: 'Turnstile', price: 0.0012 },
  { type: 'Cloudflare challenge', price: 0.0012 },
  { type: 'AWS WAF', price: 0.002 },
  { type: 'GeeTest', price: 0.0012 },
] as const;

// ── what /pricing and /v3/pricing list ────────────────────────────────────────────────────────────────────────

export type PriceRow = { name: string; price: string; note?: string };
export const m = (n: number) => `$${n >= 0.1 ? n.toFixed(2) : n}`;
export const TOKEN_PRICES = [['input', 'Input'], ['cached', 'Cached input'], ['output', 'Output']] as const;

/** Everything Platinum bills, grouped the way the products are. */
export const GROUPS: { title: string; line: string; rows: PriceRow[] }[] = [
  {
    title: 'Sandboxes',
    line: 'Billed per second while running. A stopped sandbox bills only its disk and snapshots.',
    rows: [
      { name: 'vCPU', price: '$0.0324 / vCPU-hour', note: '$0.000009 per second' },
      { name: 'RAM', price: '$0.0108 / GiB-hour', note: '$0.000003 per second' },
      { name: 'Disk', price: '$0.0526 / GB-month', note: 'running or stopped' },
      { name: 'Archived disk', price: '$0.0263 / GB-month', note: 'half the disk rate' },
      { name: 'Snapshots', price: '$0.0526 / GiB-month', note: 'the data each snapshot holds' },
      { name: 'Template builds', price: '$0.0018 / build-minute', note: 'builds that fail on our side are free' },
    ],
  },
  {
    title: 'Volumes',
    line: 'Billed on the compressed unique data each volume stores.',
    rows: [{ name: 'Storage', price: '$0.0599 / GiB-month', note: 'history included' }],
  },
  {
    title: 'Network',
    line: 'Preview-URL traffic and traffic between sandboxes are free.',
    rows: [
      { name: 'Egress', price: '$0.04 / GiB', note: 'data a sandbox sends to the internet' },
      { name: 'Residential proxy', price: '$8 / GiB', note: 'both directions, on top of egress' },
    ],
  },
  {
    title: 'Browsers',
    line: 'A browser is a sandbox, and bills exactly like one: compute while it runs, disk until you delete it. A failed create costs nothing.',
    rows: [
      {
        name: `Browser · ${BROWSER.vcpu} vCPU · ${BROWSER.ramGib} GiB · ${BROWSER.diskGb} GB`,
        price: `$${BROWSER_HOUR.toFixed(4)} / hour`,
        note: `running, headless or headful · paused: disk only, $${BROWSER_PAUSED_MONTH.toFixed(2)} a month`,
      },
      { name: 'Residential proxy', price: '$8 / GiB', note: 'the managed proxy, both directions, on top of egress' },
      {
        name: 'CAPTCHA solves',
        price: `$${Math.min(...CAPTCHA.map((c) => c.price))}–$${Math.max(...CAPTCHA.map((c) => c.price))} / solve`,
        note: `only a solve that works is billed · ${CAPTCHA.map((c) => `${c.type} $${c.price.toFixed(4)}`).join(' · ')}`,
      },
      { name: 'Session recordings', price: '$0', note: 'stored recordings are metered as storage at $0 for now' },
    ],
  },
  {
    title: 'CI/CD Runners',
    line: 'A runner is a sandbox and bills exactly like one, per second with no minimum: vCPU, RAM and its disk. The price per minute below is that sum.',
    rows: RUNNERS.map((r) => ({
      name: `${r.vcpu} vCPU · ${r.ramGib} GiB`,
      price: `$${r.perMinute.toFixed(4)} / minute`,
      note: `GitHub-hosted: $${r.github} (${Math.round((1 - r.perMinute / r.github) * 100)}% less)`,
    })),
  },
  {
    title: 'Apps and Workers',
    line: 'Early access. Both run on the same compute and storage, at the same rates.',
    rows: [
      { name: 'Apps', price: 'Sandbox rates', note: 'each app instance is a sandbox of its size and bills as one' },
      { name: 'Worker storage', price: '$0', note: 'measured, not charged until we announce it (then $0.0599 / GiB-month)' },
    ],
  },
];

export const FAQ = [
  {
    q: 'How does billing work?',
    a: 'Billing is prepaid. You buy credits and usage draws down your organization’s balance, metered per second. Auto top-up refills it from a saved card, and spend limits cap what an organization or a member can spend.',
  },
  {
    q: 'What does a stopped sandbox cost?',
    a: 'Only its disk and its snapshots. vCPU and RAM charges stop the moment a sandbox stops. Archive a stopped sandbox to halve its disk rate.',
  },
  {
    q: 'How does Platinum make money at these prices?',
    a: 'Platinum runs on rented bare metal, not on another cloud’s virtual machines. Agent sandboxes are idle most of the time, so a host offers up to 5 vCPUs per CPU core while RAM is never oversold. And Kortix runs its own product on the same infrastructure, so the fixed costs are shared.',
  },
  {
    q: 'What does self-hosting cost?',
    a: `There is no per-sandbox fee: you pay only for your hardware. One rented ${SELF_HOST.server} host costs about €${SELF_HOST.rentEurMonth[0]}–${SELF_HOST.rentEurMonth[1]} a month and runs about ${SELF_HOST_FIT} sandboxes of 2 vCPU and 4 GiB at once. Self-host for a steady 24/7 fleet or data residency; use Platinum Cloud for short-lived or spiky work.`,
  },
];

