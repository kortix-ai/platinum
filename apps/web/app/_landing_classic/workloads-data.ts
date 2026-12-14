// The Products section's tabs: one per available product, each with a short real example, a mock of what it
// makes, three facts and its docs page. Code is verbatim from docs/*.md (or the README) and highlighted server-side
// by highlight.ts; every fact must be checkable in docs or config. The repository README lists the same products.

import type { SnippetLang } from './highlight';

export type Workload = {
  id: string;
  name: string;
  title: string;
  sub: string;
  lang: SnippetLang;
  code: string;
  /** The mock card beside the code: a label and key/value rows. */
  card: { label: string; rows: [string, string][]; status: string };
  features: { t: string; d: string }[];
  href: string;
};

export const WORKLOADS: Workload[] = [
  {
    id: 'sandboxes',
    name: 'Sandboxes',
    title: 'A computer per agent.',
    sub: 'Each sandbox is a micro-VM with its own kernel, disk and network. Run anything you would run on a Linux machine.',
    lang: 'typescript',
    code: [
      'import { Platinum } from "@platinum-dev/sdk";',
      '',
      'const pt = new Platinum();  // reads PT_API_URL and PT_TOKEN',
      'const sbx = await pt.sandboxes.create({}, { waitForRunning: true });',
      '',
      'const res = await sbx.exec(["uname", "-r"]);',
      'console.log(res.stdout);  // the guest\'s own kernel',
      '',
      'const f = await sbx.fork();  // a second sandbox from this one',
    ].join('\n'),
    card: { label: 'Sandbox', status: 'running', rows: [['Template', 'pt-base'], ['Kernel', 'its own'], ['Boot', 'under a second'], ['Billing', 'per second']] },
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
    lang: 'typescript',
    code: [
      'const vol = await pt.volumes.create("data");',
      '',
      'const sbx = await pt.sandboxes.create({ volumes: { "/data": vol } }, { waitForRunning: true });',
      'await sbx.exec("echo hello > /data/hello.txt");',
      'await sbx.delete();',
      '',
      'console.log(await vol.files.readText("/hello.txt")); // hello',
    ].join('\n'),
    card: { label: 'Volume', status: 'mounted', rows: [['Name', 'data'], ['Mounted in', '3 sandboxes'], ['History', 'every change'], ['Also', 'an S3 bucket']] },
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
    title: 'A real browser for every agent.',
    sub: 'Chromium in its own micro-VM, driven over CDP from Playwright, Puppeteer or any agent framework.',
    lang: 'typescript',
    code: [
      'const browser = await pt.browsers.create({ name: "research" });',
      'const pw = await chromium.connectOverCDP(browser.cdp_url);',
      'const page = await (pw.contexts()[0] ?? await pw.newContext()).newPage();',
      '',
      'await page.goto("https://example.com");',
      'console.log(await page.title());',
    ].join('\n'),
    card: { label: 'Browser', status: 'live', rows: [['Engine', 'Chromium'], ['Protocol', 'CDP'], ['Profile', 'stays signed in'], ['Live view', 'watch, take over']] },
    features: [
      { t: 'Profiles', d: 'Save a profile and its logins carry over between runs.' },
      { t: 'Live view', d: 'Watch a session in the dashboard and take control when it needs a hand.' },
      { t: 'Any CDP client', d: 'Playwright, Puppeteer or your agent framework, unchanged.' },
    ],
    href: '/docs/browsers',
  },
  {
    id: 'runners',
    name: 'CI Runners',
    title: 'CI rebuilt for the age of agents.',
    sub: 'Agents push more code than CI was built for. Run every GitHub Actions job in its own fresh sandbox, billed by the second, by changing one line.',
    lang: 'yaml',
    code: [
      'jobs:',
      '  build:',
      '    runs-on: platinum-4vcpu-ubuntu-2404',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - run: make test',
    ].join('\n'),
    card: { label: 'Runner', status: 'job running', rows: [['Label', 'platinum-4vcpu-ubuntu-2404'], ['Sandbox', 'fresh, one per job'], ['After the job', 'deleted'], ['Caches', 'sticky disks']] },
    features: [
      { t: 'Billed by the second', d: 'A runner bills as a sandbox of its size, with no minimum. A 2-vCPU minute is $0.00252.' },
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
    lang: 'typescript',
    code: [
      'const client = new OpenAI({',
      '  baseURL: `${process.env.PT_API_URL}/v1/inference`,',
      '  apiKey: process.env.PT_TOKEN,',
      '});',
      '',
      'const completion = await client.chat.completions.create({',
      '  model: "deepseek-v4.1-flash",',
      '  messages: [{ role: "user", content: "What is 2 + 2?" }],',
      '});',
    ].join('\n'),
    card: { label: 'AI Gateway', status: '200 OK', rows: [['API', 'OpenAI-compatible'], ['Model', 'deepseek-v4.1-flash'], ['Billing', 'per token'], ['Cost', 'usage.cost, in USD']] },
    features: [
      { t: 'OpenAI-compatible', d: 'Change the base URL. Your client, tools and streaming stay as they are.' },
      { t: 'Billed per token', d: 'Every response carries what it cost, from the same credits as your sandboxes.' },
      { t: 'Your model server', d: 'A self-hosted deployment points the gateway at any OpenAI-compatible server.' },
    ],
    href: '/docs/inference',
  },
];
