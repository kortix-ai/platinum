// The /docs landing — a designed page, not a rendered markdown file. One card, like a guide page: a head, the three
// places to start, then a section per sidebar group under a `// group` heading, each a plain grid of link cards.
// Server component, zero JS.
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
    title: 'API reference',
    desc: 'Every endpoint, with a live request playground.',
  },
];

// The sidebar's groups, in its order, under its names (docs/meta.json), and each card titled as its page is in the
// sidebar: test/docs-sidebar.test.ts fails when the two drift apart. Compare, API reference and Self-hosting are left
// out: the API reference is a start card above, and the other two are for readers who already know where to look.
const SECTIONS: { label: string; items: { href: string; title: string; desc: string }[] }[] = [
  {
    label: 'Sandboxes',
    items: [
      { href: '/docs/sandboxes', title: 'Create & manage', desc: 'Create, stop, resume, resize, archive, and delete.' },
      { href: '/docs/snapshots', title: 'Snapshots & forks', desc: 'Snapshot, restore, clone, fork, and back up a sandbox.' },
      { href: '/docs/regions', title: 'Regions', desc: 'List regions and pick one at create time.' },
      { href: '/docs/networking', title: 'Networking & ports', desc: 'Expose ports with signed preview URLs; control egress.' },
    ],
  },
  {
    label: 'Inside a sandbox',
    items: [
      { href: '/docs/exec', title: 'Commands & code', desc: 'Run one-shot commands and code snippets.' },
      { href: '/docs/processes', title: 'Managed processes', desc: 'Keep servers and builds running after the request returns.' },
      { href: '/docs/filesystem', title: 'Filesystem', desc: 'Read, write, search, and watch files.' },
      { href: '/docs/terminal', title: 'Terminal & SSH', desc: 'Interactive shell access and SSH key injection.' },
    ],
  },
  {
    label: 'Templates & volumes',
    items: [
      { href: '/docs/templates', title: 'Templates', desc: 'Every sandbox boots from a template. Build one from any Docker image.' },
      { href: '/docs/declarative-builder', title: 'Declarative builder', desc: 'Define a template image as code and build it from the SDK.' },
      { href: '/docs/volumes', title: 'Volumes', desc: 'Persistent, versioned disks you mount into any sandbox.' },
    ],
  },
  {
    label: 'Guides',
    items: [
      { href: '/docs/code-interpreter', title: 'Build a code interpreter', desc: 'A Python interpreter for a model, with state between calls.' },
      { href: '/docs/docker', title: 'Run Docker', desc: 'Docker and Compose in a sandbox, with no privileged container.' },
      { href: '/docs/claude-code', title: 'Run Claude Code', desc: 'Claude Code headless, one sandbox per task.' },
      { href: '/docs/codex', title: 'Run Codex', desc: 'The Codex CLI headless, one sandbox per task.' },
      { href: '/docs/dev-sandbox', title: 'Develop inside a sandbox', desc: 'A persistent development machine with an agent inside.' },
    ],
  },
  {
    label: 'SDKs & tools',
    items: [
      { href: '/docs/sdk/typescript', title: 'TypeScript SDK', desc: 'Client reference for @platinum-dev/sdk.' },
      { href: '/docs/sdk/python', title: 'Python SDK', desc: 'Sync and async clients for platinum-sdk.' },
      { href: '/docs/cli', title: 'CLI', desc: 'The pt command: sandboxes, templates, volumes, and more.' },
      { href: '/docs/agents', title: 'MCP server & skill', desc: 'Connect a tool-calling agent with MCP, the skill, or llms.txt.' },
    ],
  },
  {
    label: 'Agent frameworks',
    items: [
      { href: '/docs/sdk/adk', title: 'Google ADK', desc: 'Shell, code, and file tools for an ADK agent.' },
      { href: '/docs/sdk/browser-use', title: 'browser-use', desc: 'A browser-use agent on a Platinum browser.' },
      { href: '/docs/sdk/deepagents', title: 'LangChain Deep Agents', desc: 'A sandbox backend for deepagents.' },
      { href: '/docs/sdk/mastra', title: 'Mastra', desc: 'A sandbox provider for a Mastra workspace.' },
      { href: '/docs/sdk/openai-agents', title: 'OpenAI Agents SDK', desc: 'Sandbox agents in Platinum microVMs.' },
      { href: '/docs/sdk/pydantic-ai', title: 'Pydantic AI', desc: 'A sandbox as a Pydantic AI agent\'s workspace.' },
    ],
  },
  {
    label: 'Organization',
    items: [
      { href: '/docs/api-keys', title: 'API keys & auth', desc: 'Mint keys, scopes, and bearer auth.' },
      { href: '/docs/secrets', title: 'Secrets', desc: 'Credentials a sandbox can spend but never holds.' },
      { href: '/docs/webhooks', title: 'Webhooks', desc: 'Signed lifecycle events pushed to your endpoint.' },
      { href: '/docs/audit', title: 'Audit log', desc: 'Who did what in your organization, and when.' },
      { href: '/docs/billing', title: 'Billing', desc: 'Credits, metering, and spend limits.' },
      { href: '/docs/referrals', title: 'Referral program', desc: 'Earn 10% of what the people you refer pay, for 12 months.' },
    ],
  },
  {
    label: 'More products',
    items: [
      { href: '/docs/browsers', title: 'Browsers', desc: 'Headless Chromium you drive with Playwright over CDP.' },
      { href: '/docs/inference', title: 'Inference', desc: 'OpenAI-compatible models at one fixed price per model.' },
    ],
  },
  {
    label: 'Migrate',
    items: [
      { href: '/docs/sdk/daytona', title: 'From Daytona', desc: 'Run the Daytona SDK against Platinum, unchanged.' },
      { href: '/docs/migrate-from-e2b', title: 'From E2B', desc: 'Map E2B calls and templates to Platinum.' },
      { href: '/docs/migrate-from-modal', title: 'From Modal', desc: 'Map Modal sandbox calls and images to Platinum.' },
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
          </div>
        </section>
      ))}
    </main>
  );
}
