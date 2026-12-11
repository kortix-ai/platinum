// Platinum's data processing addendum (DPA) and its public subprocessor list.
//
// The DPA is the Kortix DPA (version 2026-09-14): Kortix AI Corp is the contracting party for Platinum too
// (app/terms). Its Schedule C register is built from the same facts as this list in the company repo,
// kortix-ai/company sales/legal/platinum-dpa (README there: how to publish a new version). It is a draft until its
// open items close. Change both together.
//
// Once published, a customer will sign on Kortix's own Documenso through the template's public direct link: the
// Compliance row in the dashboard's Organization settings and /subprocessors will link to it. Kortix will have signed
// the template once, so nobody countersigns, and the product keeps no signing state. While DPA_SIGN_URL is null, both
// offer LEGAL_EMAIL instead, to request the DPA.
//
// A new subprocessor: add its row with `addedOn` = the day the row is LIVE on platinum.dev (the prod promotion that
// carries it, not the merge to main), and move SUBPROCESSORS_UPDATED to that day. The page shows "From <addedOn + 30
// days>". The same day, email every customer who signed the DPA (DPA Section 4: 30 days' notice; the signers are the
// completed documents of the DPA template in Documenso, each copied to legal@kortix.com; procedure in the company
// repo's sales/legal/platinum-dpa/README.md), and send the vendor no customer data before that date. Removing a
// vendor needs no notice. `addedOn` is written before the release, so set it to the planned promotion day and move
// it if the promotion slips. test/subprocessors.test.ts freezes the first list by name and location: a new vendor, or
// an existing one in a new country, needs `addedOn`.
//
// The residential proxy and captcha providers are never named on the site, in docs or in apps/web (owner,
// 2026-12-11; the API's proxy adapter names the proxy provider, and the captcha provider is named nowhere in the repo).
// Their rows say so and name them to a customer on request. A new
// vendor behind one of those rows is a new subprocessor all the same: give the row a new `addedOn` and send the
// notice, though nothing on the page changes name.

export const LEGAL_EMAIL = 'legal@kortix.com';

/** The DPA template's direct link on Kortix's Documenso, or null until it exists. */
export const DPA_SIGN_URL: string | null = null;

export type Subprocessor = {
  /** The vendor's name as customers know it. */
  name: string;
  /** What it does for Platinum, and the customer data it gets. */
  purpose: string;
  /** Where it stores or processes that data. */
  location: string;
  /** YYYY-MM-DD the row went live on platinum.dev; required for every vendor added after the first list. */
  addedOn?: string;
};

/** YYYY-MM-DD of the last change to either list. */
export const SUBPROCESSORS_UPDATED = '2026-12-11';

// Sources (2026-12-11, gh/prod ab9119a7b): the Production HOSTS and CP_HOSTS variables, the keys set in
// apps/api/.env.prod, the code that calls each vendor, and docs/multi-region-db.md. A vendor whose prod key is empty
// (OpenRouter, Groq) or that no model chain uses (Bedrock) is not on the list.
export const SUBPROCESSORS_CORE: readonly Subprocessor[] = [
  { name: 'Scaleway', purpose: 'Servers and object storage for the EU region: API servers, sandboxes, browsers, snapshots, volumes and templates', location: 'Netherlands' },
  { name: 'PlanetScale', purpose: 'Database: account, organization, billing and sandbox records', location: 'Germany; United States (a copy of account records, and records of the US region)' },
  { name: 'Cloudflare', purpose: 'DNS, and the network proxy in front of the API', location: 'Global edge network' },
  { name: 'Vercel', purpose: 'Hosting of the website, docs and dashboard; web analytics', location: 'Global edge network; United States' },
  { name: 'Better Stack', purpose: 'Error reports from the API servers and hosts', location: 'Germany' },
  { name: 'Resend', purpose: 'Transactional email', location: 'United States' },
  { name: 'Mailtrap', purpose: 'Transactional email, when the primary provider fails', location: 'United States' },
  { name: 'Stripe', purpose: 'Payments and billing', location: 'United States; European Union' },
];

export const SUBPROCESSORS_OPTIONAL: readonly Subprocessor[] = [
  { name: 'Hivelocity', purpose: 'Servers for the US region', location: 'United States' },
  { name: 'OVHcloud', purpose: 'Servers for the US region', location: 'United States' },
  { name: 'Wasabi', purpose: 'Object storage for the US region', location: 'United States' },
  { name: 'OVHcloud', purpose: 'Servers for the high-frequency EU pool, for organizations Kortix assigns to it', location: 'France' },
  // 45.81.254.124 in the Production HOSTS variable (Redfox Cloud, UAB, Vilnius). Delete the row when it leaves HOSTS.
  { name: 'Redfox Cloud', purpose: 'Servers for the high-frequency EU pool, for organizations Kortix assigns to it', location: 'Lithuania' },
  // Unnamed on purpose (header). The proxy carries sandbox and browser web traffic: network.residential_proxy on a
  // sandbox (docs/residential-proxy.md), the managed proxy on a browser, and browser auto mode (docs/browsers-auto.md).
  { name: 'Residential proxy provider', purpose: 'Residential proxy for sandbox and browser web traffic, when you turn on the residential proxy or use browser auto mode. We name it to you on request.', location: 'United Arab Emirates (company); proxy network worldwide' },
  { name: 'CAPTCHA-solving provider', purpose: 'Solving CAPTCHAs in browsers, for organizations Kortix turns it on for. We name it to you on request.', location: 'Not published by the provider' },
  { name: 'Morph', purpose: 'Model inference, when you use Platinum Inference', location: 'United States' },
  { name: 'OpenCode Zen (Anomaly Innovations)', purpose: 'Model inference, when you use Platinum Inference', location: 'United States' },
  { name: 'Google', purpose: 'Model inference (Gemini) and speech, when you use Platinum Inference', location: 'United States' },
  { name: 'Inworld', purpose: 'Speech-to-text and text-to-speech, when you use Platinum Inference', location: 'United States' },
];

const NOTICE_DAYS = 30;

/** The day a new row may start processing customer personal data, while that day is still ahead. */
export function subprocessorEffectiveDate(row: Subprocessor, today = new Date()): string | null {
  if (!row.addedOn) return null;
  const d = new Date(`${row.addedOn}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + NOTICE_DAYS);
  return d > today ? d.toISOString().slice(0, 10) : null;
}

/** 2026-12-11 -> December 11, 2026 */
export function formatLegalDate(isoDay: string): string {
  return new Date(`${isoDay}T00:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}
