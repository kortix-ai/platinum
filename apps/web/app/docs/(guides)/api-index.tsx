// /docs/api — designed index over the live operation pages: every endpoint,
// grouped by resource, with method chips. Data comes straight from the same
// source the sidebar uses, so it can never list a dead endpoint.
import Link from 'next/link';
import { BracketsAngle } from '@phosphor-icons/react/dist/ssr';
import { source } from '@/lib/source';

const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const GROUP_TITLES: Record<string, string> = {
  sandboxes: 'Sandboxes',
  files: 'Files',
  volumes: 'Volumes',
  browsers: 'Browsers',
  templates: 'Templates',
  runners: 'Runners',
  inference: 'AI Gateway',
  secrets: 'Secrets',
  webhooks: 'Webhooks',
  billing: 'Billing',
  audit: 'Audit',
  platform: 'Platform',
};
const GROUP_ORDER = Object.keys(GROUP_TITLES);
const groupRank = (key: string) => {
  const idx = GROUP_ORDER.indexOf(key);
  return idx === -1 ? GROUP_ORDER.length : idx;
};
/** A group's heading: its title, or its key with a capital. */
const groupTitle = (key: string) => GROUP_TITLES[key] ?? key.charAt(0).toUpperCase() + key.slice(1);

export function ApiIndex() {
  const ops = source
    .getPages()
    .filter((p) => p.url.startsWith('/docs/api/') && (p.data as any)._openapi?.method)
    .map((p) => ({
      url: p.url,
      title: String(p.data.title ?? p.url),
      method: String((p.data as any)._openapi.method).toUpperCase(),
      group: p.url.split('/')[3] ?? 'other',
    }));

  const groups = new Map<string, typeof ops>();
  for (const op of ops) {
    if (!groups.has(op.group)) groups.set(op.group, []);
    groups.get(op.group)!.push(op);
  }
  for (const list of groups.values()) {
    list.sort(
      (a, b) =>
        a.title.localeCompare(b.title) || METHOD_ORDER.indexOf(a.method) - METHOD_ORDER.indexOf(b.method),
    );
  }
  const ordered = [...groups.entries()].sort(
    ([a], [b]) => groupRank(a) - groupRank(b) || a.localeCompare(b),
  );

  return (
    <main className="pt-index">
      <header className="pt-index-hero">
        <span className="pt-docs-eyebrow pt-index-chip">
          <span className="pt-docs-eyebrow-icon" aria-hidden><BracketsAngle /></span>
          <span>API reference</span>
        </span>
        <h1 className="pt-index-title">Every endpoint, <strong>with a live playground.</strong></h1>
        <p className="pt-index-lede">
          Every endpoint of the Platinum REST API, generated from the OpenAPI spec. Open any
          operation and send a real request from the playground.
        </p>
      </header>

      {ordered.map(([key, list]) => (
        <section key={key} className="pt-api-cell" aria-label={groupTitle(key)}>
          <h2 className="pt-index-h2 pt-api-h2">
            {groupTitle(key)}
            <span className="pt-api-count">{list.length}</span>
          </h2>
          <div className="pt-api-list">
            {list.map((op) => (
              <Link key={op.url} href={op.url} className="pt-api-row">
                <span className={`pt-method pt-method-${op.method.toLowerCase()}`}>{op.method}</span>
                <span className="pt-api-title">{op.title}</span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </main>
  );
}
