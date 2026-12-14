// The home page's product sections: one per available product, each with a headline, a line, an illustration
// (product-art.tsx, keyed by id), three facts and its docs page. Every fact must be checkable in docs or config.
// The repository README lists the same products.

export type Workload = {
  id: string;
  name: string;
  title: string;
  sub: string;
  features: { t: string; d: string }[];
  href: string;
};

export const WORKLOADS: Workload[] = [
  {
    id: 'sandboxes',
    name: 'Sandboxes',
    title: 'A computer per agent.',
    sub: 'Each sandbox is a micro-VM with its own kernel, disk and network. Run anything you would run on a Linux machine.',
    features: [
      { t: 'Running in under a second', d: 'From the create call to running code.' },
      { t: 'Stop and resume', d: 'Stop a sandbox at any time. Resume it later with its memory kept.' },
      { t: 'Snapshot and fork', d: 'Copy a running sandbox into as many identical ones as you need.' },
    ],
    href: '/docs/sandboxes',
  },
  {
    id: 'volumes',
    name: 'Volumes',
    title: 'A shared drive for your agents.',
    sub: 'Persistent storage that every sandbox can mount. Files outlive the sandbox that wrote them, every change is saved, and each volume is also an S3 bucket.',
    features: [
      { t: 'Mount it everywhere', d: 'Many sandboxes mount one volume at once and see the same files.' },
      { t: 'Undo anything', d: 'Every change is a commit. Tag a version, fork it, or go back to it.' },
      { t: 'An S3 bucket too', d: 'Read and write the same files with any S3 client, no sandbox needed.' },
    ],
    href: '/docs/volumes',
  },
  {
    id: 'browsers',
    name: 'Browsers',
    title: 'Browsers built not to get blocked.',
    sub: 'Chromium in its own micro-VM with one consistent desktop fingerprint, residential exits and signed requests, so your agents get through sites that turn bots away. Drive it from Playwright, Puppeteer or any agent framework.',
    features: [
      { t: 'One consistent fingerprint', d: 'User agent and client hints agree and never say HeadlessChrome. Country, timezone, locale and platform match in every page, frame and worker.' },
      { t: 'Residential exits', d: 'Send traffic through the managed residential proxy from the country you pick, or through your own proxy.' },
      { t: 'Past the checkbox', d: 'The browser clicks Cloudflare Turnstile by itself, and Web Bot Auth signs requests for sites that verify agents.' },
    ],
    href: '/docs/browsers',
  },
  {
    id: 'runners',
    name: 'CI Runners',
    title: 'CI rebuilt for the age of agents.',
    sub: 'Agents push more code than CI was built for. Run every GitHub Actions job in its own fresh sandbox at about half the price of GitHub-hosted runners, by changing one line.',
    features: [
      { t: 'About 2× cheaper', d: 'A 4-vCPU minute is $0.00504 on Platinum and $0.012 on a GitHub-hosted 4-core runner. Billed by the second, no minimum.' },
      { t: 'Clean every time', d: 'Each job gets a fresh sandbox, deleted when the job ends. Sticky disks keep build caches warm.' },
      { t: 'One line', d: 'Point runs-on: at a Platinum label. Other jobs keep running where they run today.' },
    ],
    href: '/docs/runners',
  },
  {
    id: 'ai-gateway',
    name: 'AI Gateway',
    title: 'One endpoint for every model.',
    sub: 'Open models over an OpenAI-compatible API, with failover between providers. Use any OpenAI client with a Platinum key.',
    features: [
      { t: 'OpenAI-compatible', d: 'Change the base URL. Your client, tools and streaming stay as they are.' },
      { t: 'Billed per token', d: 'Every response carries what it cost, from the same credits as your sandboxes.' },
      { t: 'Your model server', d: 'A self-hosted deployment points the gateway at any OpenAI-compatible server.' },
    ],
    href: '/docs/inference',
  },
];
