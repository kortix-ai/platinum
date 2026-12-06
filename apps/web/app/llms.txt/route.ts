// /llms.txt — a compact index of the docs for language models (the emerging
// convention). Lists every page with its URL and one-line description.
import { source } from '@/lib/source';
import { SITE_ORIGIN } from '@/lib/site';
import { AUTOMATION_POLICY } from '@/lib/agent-discovery';
import { posts } from '@/lib/blog-source';
import { blogLlmsLines } from '@/lib/blog';
import { changelogLlmsLines } from '@/lib/changelog';

export const revalidate = false;

// The summary answers what a reader comparing sandbox providers asks first: what it is, what runs on it, what it
// costs, where it runs, and how to move from another provider. Rates must match docs/billing.md
// (test/llms-txt.test.ts holds them to it). A migration line is printed only when its docs page exists.
export const SUMMARY = [
  '> Platinum is a sandbox cloud for AI agents. Each sandbox is a Cloud Hypervisor microVM with its own kernel, on bare metal.',
  '> It runs AI-generated code, coding agents, code interpreters, evals and RL rollouts, and app-builder previews.',
  '> Stop keeps memory and running processes where it can, and a stopped sandbox bills only its disk; start resumes it.',
  '> Price: $0.0324 per vCPU-hour plus $0.0108 per GiB-hour of RAM, billed per second while running; 2 vCPU / 4 GiB is $0.108 an hour.',
  '> Regions: EU by default, US on request. Templates come from any Docker image. Clients: TypeScript and Python SDKs, the pt CLI, an MCP server.',
];
const MIGRATIONS: Array<[string, string]> = [
  ['/docs/sdk/browserbase-steel', '> From Browserbase or Steel: their SDKs run on Platinum browsers with a changed base URL'],
  ['/docs/sdk/browser-vendors', '> From Kernel, Browser Use, Hyperbrowser or Anchor: their SDKs run on Platinum browsers with a changed base URL'],
  ['/docs/sdk/daytona', '> From Daytona: the Daytona SDK runs against Platinum unchanged'],
  ['/docs/sdk/e2b', '> From E2B: the E2B SDK runs against Platinum unchanged'],
  ['/docs/migrate-from-e2b', '> From E2B: a guide maps every E2B SDK call to Platinum'],
  ['/docs/migrate-from-modal', '> From Modal: a guide maps every Modal Sandbox call to Platinum'],
];

export function GET() {
  const pages = source.getPages();
  const urls = new Set(pages.map((p: { url: string }) => p.url));
  const lines = ['# Platinum Documentation', '', ...SUMMARY];
  for (const [url, text] of MIGRATIONS) if (urls.has(url)) lines.push(`${text}: ${SITE_ORIGIN}${url}`);
  lines.push('');
  lines.push(`- [Automation identification policy](${SITE_ORIGIN}/automation.md) — ${AUTOMATION_POLICY}`, '');
  for (const p of pages) {
    const desc = (p.data as any).description ? ` — ${(p.data as any).description}` : '';
    lines.push(`- [${p.data.title ?? p.url}](${SITE_ORIGIN}${p.url})${desc}`);
  }
  // The blog's posts, under their own heading, once one is published.
  lines.push(...blogLlmsLines(posts, SITE_ORIGIN));
  // What shipped, by week (app/changelog, lib/changelog.ts).
  lines.push(...changelogLlmsLines(SITE_ORIGIN));
  lines.push('', 'Full corpus: /llms-full.txt');
  return new Response(lines.join('\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
