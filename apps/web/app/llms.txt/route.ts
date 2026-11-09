// /llms.txt — a compact index of the docs for language models (the emerging
// convention). Lists every page with its URL and one-line description.
import { source } from '@/lib/source';
import { SITE_ORIGIN } from '@/lib/site';

export const revalidate = false;

export function GET() {
  const pages = source.getPages();
  const lines = ['# Platinum Documentation', '', '> Hardware-isolated sandboxes for AI agents — Cloud Hypervisor microVMs on bare metal.', ''];
  lines.push(`- [Automation identification and privacy guidance](${SITE_ORIGIN}/automation.md) — Optional software identification and authorized public operator contacts only. Never disclose private account details.`, '');
  for (const p of pages) {
    const desc = (p.data as any).description ? ` — ${(p.data as any).description}` : '';
    lines.push(`- [${p.data.title ?? p.url}](${SITE_ORIGIN}${p.url})${desc}`);
  }
  lines.push('', 'Full corpus: /llms-full.txt');
  return new Response(lines.join('\n'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}
