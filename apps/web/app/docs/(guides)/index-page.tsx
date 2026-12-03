// The /docs landing: a designed page, not a rendered markdown file. One card, like a guide page: the hero with the
// install lines, the product map (one card per product, its icon in an accent circle like the page eyebrow), then
// every sidebar group as a compact column of links. Server component, zero JS.
import Link from 'next/link';
import type { ComponentType } from 'react';
import {
  ArrowRight, Browser, BracketsAngle, Buildings, Command, CubeFocus, GithubLogo, HardDrive, Lightbulb, Lightning,
  Robot, ArrowsLeftRight, Sparkle, Stack, Wrench,
} from '@phosphor-icons/react/dist/ssr';

type Icon = ComponentType<{ size?: number; weight?: 'regular' | 'bold' | 'fill' }>;

// One card per product, in the sidebar's order. test/docs-sidebar.test.ts checks every one-page sidebar group is here.
const PRODUCTS: { href: string; title: string; desc: string; icon: Icon }[] = [
  { href: '/docs/sandboxes', title: 'Sandboxes', desc: 'A microVM per agent: its own kernel and disk. Stop, resume, snapshot and fork it.', icon: CubeFocus },
  { href: '/docs/templates', title: 'Templates', desc: 'Every sandbox boots from a template. Build one from any Docker image.', icon: Stack },
  { href: '/docs/volumes', title: 'Volumes', desc: 'Persistent, versioned disks you mount into any sandbox.', icon: HardDrive },
  { href: '/docs/browsers', title: 'Browsers', desc: 'Headless Chromium you drive with Playwright over CDP.', icon: Browser },
  { href: '/docs/runners', title: 'Runners', desc: 'GitHub Actions jobs, each in its own fresh sandbox.', icon: GithubLogo },
  { href: '/docs/inference', title: 'Inference', desc: 'OpenAI-compatible models behind one API key.', icon: Sparkle },
];

const GROUP_ICON: Record<string, Icon> = {
  Sandboxes: CubeFocus, 'Run code': Lightning, 'Templates & builds': Wrench, 'SDKs & CLI': Command, Account: Buildings,
  Examples: Lightbulb, 'Agent frameworks': Robot, Migrate: ArrowsLeftRight,
};

// The sidebar's dropdown groups, in its order, under its names (docs/meta.json), each link titled as its page is in
// the sidebar: test/docs-sidebar.test.ts fails when the two drift apart. Get started, Compare, API reference and
// Self-hosting are left out: the hero covers the first and third, and the others are for readers who know where to look.
const SECTIONS: { label: string; items: { href: string; title: string; desc: string }[] }[] = [
  {
    label: 'Sandboxes',
    items: [
      { href: '/docs/sandboxes', title: 'Create & manage', desc: 'Create, stop, resume, resize, archive, and delete.' },
      { href: '/docs/snapshots', title: 'Snapshots & forks', desc: 'Snapshot, restore, clone, fork, and back up a sandbox.' },
      { href: '/docs/networking', title: 'Networking & ports', desc: 'Expose ports with signed preview URLs; control egress.' },
      { href: '/docs/regions', title: 'Regions', desc: 'List regions and pick one at create time.' },
    ],
  },
  {
    label: 'Run code',
    items: [
      { href: '/docs/exec', title: 'Commands & code', desc: 'Run one-shot commands and code snippets.' },
      { href: '/docs/processes', title: 'Managed processes', desc: 'Keep servers and builds running after the request returns.' },
      { href: '/docs/filesystem', title: 'Filesystem', desc: 'Read, write, search, and watch files.' },
      { href: '/docs/terminal', title: 'Terminal & SSH', desc: 'Interactive shell access and SSH key injection.' },
    ],
  },
  {
    label: 'Templates & builds',
    items: [
      { href: '/docs/templates', title: 'Templates', desc: 'Every sandbox boots from a template. Build one from any Docker image.' },
      { href: '/docs/declarative-builder', title: 'Declarative builder', desc: 'Define a template image as code and build it from the SDK.' },
    ],
  },
  {
    label: 'SDKs & CLI',
    items: [
      { href: '/docs/sdk/typescript', title: 'TypeScript SDK', desc: 'Client reference for @platinum-dev/sdk.' },
      { href: '/docs/sdk/python', title: 'Python SDK', desc: 'Sync and async clients for platinum-sdk.' },
      { href: '/docs/cli', title: 'CLI', desc: 'The pt command: sandboxes, templates, volumes, and more.' },
      { href: '/docs/agents', title: 'MCP server & skill', desc: 'Connect a tool-calling agent with MCP, the skill, or llms.txt.' },
    ],
  },
  {
    label: 'Account',
    items: [
      { href: '/docs/secrets', title: 'Secrets', desc: 'Credentials a sandbox can spend but never holds.' },
      { href: '/docs/webhooks', title: 'Webhooks', desc: 'Signed lifecycle events pushed to your endpoint.' },
      { href: '/docs/audit', title: 'Audit log', desc: 'Who did what in your organization, and when.' },
      { href: '/docs/billing', title: 'Billing', desc: 'Credits, metering, and spend limits.' },
      { href: '/docs/referrals', title: 'Referral program', desc: 'Earn 10% of what the people you refer pay, for 12 months.' },
    ],
  },
  {
    label: 'Examples',
    items: [
      { href: '/docs/code-interpreter', title: 'Build a code interpreter', desc: 'A Python interpreter for a model, with state between calls.' },
      { href: '/docs/docker', title: 'Run Docker', desc: 'Docker and Compose in a sandbox, with no privileged container.' },
      { href: '/docs/claude-code', title: 'Run Claude Code', desc: 'Claude Code headless, one sandbox per task.' },
      { href: '/docs/codex', title: 'Run Codex', desc: 'The Codex CLI headless, one sandbox per task.' },
      { href: '/docs/dev-sandbox', title: 'Develop inside a sandbox', desc: 'A persistent development machine with an agent inside.' },
    ],
  },
  {
    label: 'Agent frameworks',
    items: [
      { href: '/docs/sdk/adk', title: 'Google ADK', desc: 'Shell, code, and file tools for an ADK agent.' },
      { href: '/docs/sdk/deepagents', title: 'LangChain Deep Agents', desc: 'A sandbox backend for deepagents.' },
      { href: '/docs/sdk/mastra', title: 'Mastra', desc: 'A sandbox provider for a Mastra workspace.' },
      { href: '/docs/sdk/openai-agents', title: 'OpenAI Agents SDK', desc: 'Sandbox agents in Platinum microVMs.' },
      { href: '/docs/sdk/pydantic-ai', title: 'Pydantic AI', desc: 'A sandbox as a Pydantic AI agent\'s workspace.' },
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
      <header className="pt-index-hero">
        <span className="pt-docs-eyebrow pt-index-chip">
          <span className="pt-docs-eyebrow-icon" aria-hidden><BracketsAngle /></span>
          <span>Documentation</span>
        </span>
        <h1 className="pt-index-title">The sandbox cloud <strong>for AI agents.</strong></h1>
        <p className="pt-index-lede">
          Give an agent its own microVM: own kernel, own disk, hardware-isolated. Run any code, keep the state between
          calls, and drive it from the SDK, the API or the CLI.
        </p>
        <div className="pt-index-actions">
          <Link href="/docs/quickstart" className="pt-index-btn pt-index-btn-primary">
            Quickstart <ArrowRight size={14} weight="bold" aria-hidden />
          </Link>
          <Link href="/docs/api" className="pt-index-btn">API reference</Link>
        </div>
        <div className="pt-index-install" aria-label="Install">
          <code><span className="pt-index-prompt">$</span> npm i @platinum-dev/sdk</code>
          <code><span className="pt-index-prompt">$</span> pip install platinum-sdk</code>
          <code><span className="pt-index-prompt">$</span> npm i -g @platinum-dev/cli</code>
        </div>
      </header>

      <section className="pt-index-section" aria-label="Products">
        <h2 className="pt-index-h2">Products</h2>
        <div className="pt-index-products">
          {PRODUCTS.map(({ href, title, desc, icon: Icon }) => (
            <Link key={href} href={href} className="pt-product">
              <span className="pt-product-icon" aria-hidden><Icon size={18} /></span>
              <span className="pt-product-title">{title}</span>
              <span className="pt-product-desc">{desc}</span>
              <ArrowRight className="pt-product-arrow" size={16} aria-hidden />
            </Link>
          ))}
        </div>
      </section>

      <section className="pt-index-section" aria-label="Browse the docs">
        <h2 className="pt-index-h2">Browse the docs</h2>
        <div className="pt-index-groups">
          {SECTIONS.map((s) => {
            const Icon = GROUP_ICON[s.label];
            return (
              <nav key={s.label} className="pt-index-group" aria-label={s.label}>
                <h3>{Icon ? <Icon size={14} /> : null}{s.label}</h3>
                <ul>
                  {s.items.map((c) => (
                    <li key={c.href}><Link href={c.href} title={c.desc}>{c.title}</Link></li>
                  ))}
                </ul>
              </nav>
            );
          })}
        </div>
      </section>
    </main>
  );
}
