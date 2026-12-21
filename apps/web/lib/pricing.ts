// Every price /pricing lists, in one place. The source of truth is docs/billing.md (the meters, credits and tiers),
// docs/browsers-captcha.md (CAPTCHA solves), docs/runners.md (runner sizes) and apps/api/src/inferenceModels.ts
// (the public models); test/pricing-page.test.ts holds this file to them, so a price changes there first.

export type Rate = {
  name: string;
  /** USD per `unit`. */
  usd: number;
  unit: string;
  /** What one `unit` is in seconds, when the rate is time-based and can be shown per second; else omitted. */
  perSeconds?: number;
  /** The unit of the per-second view, e.g. "per vCPU-second". */
  secondUnit?: string;
  note?: string;
};

export const HOURS_PER_MONTH = 730;

export const COMPUTE: Rate[] = [
  { name: 'vCPU', usd: 0.0324, unit: 'per vCPU-hour', perSeconds: 3600, secondUnit: 'per vCPU-second', note: 'While the sandbox runs' },
  { name: 'RAM', usd: 0.0108, unit: 'per GiB-hour', perSeconds: 3600, secondUnit: 'per GiB-second', note: 'While the sandbox runs' },
];

export const STORAGE: Rate[] = [
  { name: 'Sandbox disk', usd: 0.0526, unit: 'per GB-month', note: 'The disk size you choose, billed while the sandbox exists, running or stopped' },
  { name: 'Archived disk', usd: 0.0263, unit: 'per GB-month', note: 'Half the disk rate. Stopped sandboxes archive after 7 days' },
  { name: 'Snapshots', usd: 0.0526, unit: 'per GiB-month', note: 'The data each snapshot you take holds' },
  { name: 'Volumes', usd: 0.0599, unit: 'per GiB-month', note: 'Compressed unique data, measured daily' },
];

export const NETWORK: Rate[] = [
  { name: 'Egress', usd: 0.04, unit: 'per GiB', note: 'Data a sandbox sends to the internet. Ingress, preview URLs and traffic between sandboxes are free' },
  { name: 'Residential proxy', usd: 8, unit: 'per GiB', note: 'Both directions, on top of egress' },
];

export const BUILDS: Rate[] = [
  { name: 'Template builds', usd: 0.0018, unit: 'per build-minute', note: 'Run time of the last attempt. Queue time and platform faults are free' },
];

export const CAPTCHA: Rate[] = [
  { name: 'reCAPTCHA v2', usd: 0.0008, unit: 'per solve' },
  { name: 'reCAPTCHA v2 Enterprise', usd: 0.001, unit: 'per solve' },
  { name: 'reCAPTCHA v3', usd: 0.001, unit: 'per solve' },
  { name: 'reCAPTCHA v3 Enterprise', usd: 0.003, unit: 'per solve' },
  { name: 'Turnstile', usd: 0.0012, unit: 'per solve' },
  { name: 'Cloudflare challenge', usd: 0.0012, unit: 'per solve' },
  { name: 'AWS WAF', usd: 0.002, unit: 'per solve' },
  { name: 'GeeTest', usd: 0.0012, unit: 'per solve' },
];

/** GitHub Actions runner labels (docs/runners.md): 4 GB of memory per vCPU. Billed as a sandbox of that size.
 *  `githubUsd`: GitHub's per-minute price for its Linux x64 runner of the same core count
 *  (docs.github.com/en/billing/reference/actions-runner-pricing, read 2026-12-14). */
export const RUNNERS: { label: string; vcpu: number; memGb: number; githubUsd: number }[] = [
  { label: 'platinum-2vcpu-ubuntu-2404', vcpu: 2, memGb: 8, githubUsd: 0.006 },
  { label: 'platinum-4vcpu-ubuntu-2404', vcpu: 4, memGb: 16, githubUsd: 0.012 },
  { label: 'platinum-8vcpu-ubuntu-2404', vcpu: 8, memGb: 32, githubUsd: 0.022 },
  { label: 'platinum-16vcpu-ubuntu-2404', vcpu: 16, memGb: 64, githubUsd: 0.042 },
  { label: 'platinum-32vcpu-ubuntu-2404', vcpu: 32, memGb: 128, githubUsd: 0.082 },
];

/** vCPU and memory for one minute of a runner of this size (disk and egress bill on top). */
export const runnerMinuteUsd = (vcpu: number, memGb: number) => (vcpu * COMPUTE[0].usd + memGb * COMPUTE[1].usd) / 60;

/** The public AI Gateway models (apps/api/src/inferenceModels.ts, not private), USD per 1M tokens. */
export const MODELS: { id: string; name: string; input: number; cachedInput: number; output: number }[] = [
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', input: 0.3, cachedInput: 0.006, output: 1.2 },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', input: 0.15, cachedInput: 0.03, output: 0.5 },
  { id: 'ergo-1.0', name: 'Amazon Ergo', input: 1.5, cachedInput: 0.04, output: 3.75 },
];

/** What costs nothing (docs/billing.md, docs/browsers-recordings.md). */
export const FREE: string[] = [
  'Stopped sandboxes: no vCPU or RAM, only disk',
  'Ingress, preview URL traffic and traffic between sandboxes',
  'Requests the sandbox proxy serves',
  'Browser session recordings, for now',
  'Worker storage, until Platinum announces the charge',
  'GPU attachments',
  'Failed CAPTCHA solves and template builds that fail from a platform fault',
  'Self-hosting: run the whole platform on your machines, with no Platinum bill',
];

export const CREDIT_PACKS = [10, 50, 200];

/** Tiers rise with the credit an organization has paid for (docs/billing.md, Sandbox limits). */
export const TIERS: { tier: string; reached: string; pool: string; perSandbox: string }[] = [
  { tier: 'free', reached: 'A new organization', pool: '4 vCPU, 8 GiB RAM, 40 GB disk', perSandbox: '2 vCPU, 2 GiB RAM, 10 GB disk' },
  { tier: 't1', reached: '$5 paid', pool: '10 vCPU, 10 GiB RAM, 100 GB disk', perSandbox: '4 vCPU, 4 GiB RAM, 20 GB disk' },
  { tier: 't2', reached: '$25 paid', pool: '64 vCPU, 128 GiB RAM, 1,000 GB disk', perSandbox: '8 vCPU, 16 GiB RAM, 50 GB disk' },
  { tier: 't3', reached: '$100 paid', pool: '128 vCPU, 256 GiB RAM, 2,000 GB disk', perSandbox: '16 vCPU, 32 GiB RAM, 100 GB disk' },
  { tier: 't4', reached: '$500 paid', pool: '256 vCPU, 512 GiB RAM, 4,000 GB disk', perSandbox: '16 vCPU, 32 GiB RAM, 100 GB disk' },
  { tier: 't5', reached: '$2,000 paid in 30 days', pool: '512 vCPU, 1 TiB RAM, 8,000 GB disk', perSandbox: '16 vCPU, 32 GiB RAM, 100 GB disk' },
];

/** A price with as many decimals as it needs, at least two: $0.0324, $0.04, $8.00, $0.000009. */
export function usd(n: number): string {
  if (n >= 1) return `$${n.toFixed(2)}`;
  const s = n.toFixed(9).replace(/0+$/, '');
  const decimals = s.split('.')[1]?.length ?? 0;
  return `$${decimals < 2 ? n.toFixed(2) : s}`;
}
