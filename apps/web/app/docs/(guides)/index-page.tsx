// The /docs landing — a designed page, not a rendered markdown file. Rows of cards on the docs ground, like the
// landing's cell grid: a head card, the three places to start, then one row per sidebar group under a `// group`
// heading card. Server component, zero JS.
import Link from 'next/link';
import { ArrowRight } from '@phosphor-icons/react/dist/ssr';

const START = [
  {
    href: '/docs/quickstart',
    title: 'Quickstart',
    desc: 'API key to a running sandbox and first exec, in under a minute.',
  },
  {
    href: '/docs/sandboxes',
    title: 'Sandboxes',
    desc: 'Create, run, and manage the core unit.',
  },
  {
    href: '/docs/api',
    title: 'API Reference',
    desc: 'Every endpoint, with a live request playground.',
  },
];

const SECTIONS: { label: string; items: { href: string; title: string; desc: string }[] }[] = [
  {
    label: 'Sandboxes',
    items: [
      { href: '/docs/sandboxes', title: 'Sandboxes', desc: 'Create, list, resize, archive, and delete.' },
      { href: '/docs/regions', title: 'Regions', desc: 'List regions and pick one at create time.' },
      { href: '/docs/networking', title: 'Networking', desc: 'Expose ports with signed preview URLs; control egress.' },
    ],
  },
  {
    label: 'Templates & state',
    items: [
      { href: '/docs/templates', title: 'Templates', desc: 'Every sandbox boots from a template. Build one from any Docker image.' },
      { href: '/docs/declarative-builder', title: 'Declarative builder', desc: 'Define an image as code and build it from the SDK.' },
      { href: '/docs/snapshots', title: 'Snapshots', desc: 'Snapshot, restore, clone, fork, and back up state.' },
      { href: '/docs/volumes', title: 'Volumes', desc: 'Persistent, versioned disks you mount into any sandbox.' },
    ],
  },
  {
    label: 'Work inside',
    items: [
      { href: '/docs/exec', title: 'Processes & code', desc: 'Run commands and code inside a sandbox.' },
      { href: '/docs/filesystem', title: 'Filesystem', desc: 'Read, write, search, and watch files.' },
      { href: '/docs/terminal', title: 'Terminal & SSH', desc: 'Interactive shell access and SSH key injection.' },
    ],
  },
  {
    label: 'Platform',
    items: [
      { href: '/docs/webhooks', title: 'Webhooks', desc: 'Signed lifecycle events pushed to your endpoint.' },
      { href: '/docs/billing', title: 'Billing', desc: 'Credits, metering, and spend limits.' },
      { href: '/docs/audit', title: 'Audit log', desc: 'Who did what in your organization, and when.' },
      { href: '/docs/api-keys', title: 'API keys', desc: 'Mint keys, scopes, and bearer auth.' },
    ],
  },
  {
    label: 'Clients',
    items: [
      { href: '/docs/sdk/typescript', title: 'TypeScript SDK', desc: 'Client reference for @platinum-dev/sdk.' },
      { href: '/docs/sdk/python', title: 'Python SDK', desc: 'Sync and async clients for platinum-sdk.' },
      { href: '/docs/cli', title: 'CLI', desc: 'Sandboxes, templates, volumes, and snapshots from the pt command line.' },
    ],
  },
];

export function DocsIndex() {
  return (
    <main className="pt-index">
      <header className="pt-index-cell pt-index-hero">
        <span className="pt-index-eyebrow">Documentation</span>
        <h1 className="pt-index-title">The sandbox cloud <strong>for AI agents.</strong></h1>
        <p className="pt-index-lede">
          Give an agent its own microVM: own kernel, own disk, hardware-isolated. Boot one in
          under a second, run any code, and keep the state between calls. From the SDK, API, or CLI.
        </p>
      </header>

      <nav className="pt-index-row" aria-label="Start here">
        {START.map((c) => (
          <Link key={c.href} href={c.href} className="pt-card pt-index-cell pt-card-start">
            <span className="pt-card-title">{c.title}</span>
            <span className="pt-card-desc">{c.desc}</span>
            <ArrowRight className="pt-card-arrow" size={16} aria-hidden />
          </Link>
        ))}
      </nav>

      {SECTIONS.map((s) => (
        <section key={s.label} className="pt-index-section" aria-label={s.label}>
          <div className="pt-index-cell pt-index-head">
            <h2>{s.label}</h2>
          </div>
          <div className="pt-index-row">
            {s.items.map((c) => (
              <Link key={c.href} href={c.href} className="pt-card pt-index-cell">
                <span className="pt-card-title">{c.title}</span>
                <span className="pt-card-desc">{c.desc}</span>
              </Link>
            ))}
            {/* fill the row's empty slots with blank cards, so the ground never shows as a hole */}
            {Array.from({ length: (3 - (s.items.length % 3)) % 3 }, (_, i) => (
              <div key={`f${i}`} className="pt-index-cell pt-index-fill" aria-hidden />
            ))}
          </div>
        </section>
      ))}
    </main>
  );
}
