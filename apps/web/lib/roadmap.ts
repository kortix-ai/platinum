// The roadmap: where each Platinum product stands, as one typed list. /roadmap renders it (app/roadmap/page.tsx) and
// the repository README's Roadmap section says the same in prose, so change both together.
//
// Stages: Available (shipped for everyone), Early access (shipped behind a config switch, `flag`), Planned (not built
// yet). No dates: a planned item names what it does, not when.

export type RoadmapStage = 'Available' | 'Early access' | 'Planned';

export type RoadmapItem = {
  title: string;
  body: string;
  /** The config switch an early-access product sits behind (apps/api/src/config.ts). */
  flag?: string;
  /** Where to read more. */
  link?: { href: string; label: string };
};

export const ROADMAP_STAGES: readonly { stage: RoadmapStage; line: string; items: readonly RoadmapItem[] }[] = [
  {
    stage: 'Available',
    line: 'Shipped and on for every deployment.',
    items: [
      {
        title: 'Sandboxes',
        body: 'A micro-VM per agent with its own kernel. Run commands, files and long-lived processes; snapshot, fork, or stop and resume with memory kept.',
        link: { href: '/docs/sandboxes', label: 'Sandboxes docs' },
      },
      {
        title: 'Volumes',
        body: 'Versioned file stores that outlive every sandbox. Every change is a commit you can tag, fork or roll back, and many sandboxes can mount one volume.',
        link: { href: '/docs/volumes', label: 'Volumes docs' },
      },
      {
        title: 'Templates',
        body: 'Build the starting disk from any Linux container image, or from a declarative spec.',
        link: { href: '/docs/templates', label: 'Templates docs' },
      },
      {
        title: 'Networking and secrets',
        body: 'Signed preview URLs, egress rules per sandbox, and secrets the host adds to outbound requests so the sandbox never sees them.',
        link: { href: '/docs/networking', label: 'Networking docs' },
      },
      {
        title: 'Self-hosting and regions',
        body: 'Run the whole control plane on infrastructure you own. Enroll any Linux machine with KVM as capacity, in one region or many, and one control plane schedules across all of it.',
        link: { href: '/docs/regions', label: 'Regions docs' },
      },
    ],
  },
  {
    stage: 'Early access',
    line: 'Shipped behind a config switch. Each deployment turns it on when it is ready.',
    items: [
      {
        title: 'CI/CD Runners',
        body: 'GitHub Actions jobs, each in a fresh single-use micro-VM, with GitHub’s cache protocol served on every host. Change one `runs-on:` line.',
        flag: 'runners.enabled',
        link: { href: '/dashboard#runners', label: 'Open Runners' },
      },
      {
        title: 'Apps',
        body: 'Deploy a web app from a Git repository. Each deploy is blue-green: traffic moves only after the new version passes its health check.',
        flag: 'flags.apps_enabled',
      },
      {
        title: 'Workers',
        body: 'Run Cloudflare Workers projects on your own hosts, unmodified: Durable Objects, KV, R2, D1, Queues, Workflows and cron triggers.',
        flag: 'flags.cell_runtime_enabled',
      },
      {
        title: 'Browsers',
        body: 'Headless Chromium, each in its own sandbox, driven with Playwright over CDP. Profiles keep their logins between runs.',
        flag: 'flags.browsers_enabled',
        link: { href: '/docs/browsers', label: 'Browsers docs' },
      },
      {
        title: 'Inference routing',
        body: 'One OpenAI-compatible endpoint in front of on-demand API providers, with failover between them and one price per model. Today it routes; it does not run models itself.',
        flag: 'flags.inference_enabled',
        link: { href: '/docs/inference', label: 'Inference docs' },
      },
    ],
  },
  {
    stage: 'Planned',
    line: 'Not built yet. This is where Platinum is going.',
    items: [
      {
        title: 'GPU compute',
        body: 'Enroll GPU machines the way you enroll KVM hosts. The control plane schedules GPU workloads on them next to everything else.',
      },
      {
        title: 'Deploy your own inference',
        body: 'Serve open models on your own GPUs from the same control plane, behind the same OpenAI-compatible endpoint.',
      },
      {
        title: 'Hybrid inference',
        body: 'Split each model’s traffic by percentage between your own GPU compute and on-demand API providers, and change the split at any time.',
      },
      {
        title: 'General availability for early access',
        body: 'Runners, Apps, Workers and Browsers leave early access and are on by default.',
      },
    ],
  },
];
