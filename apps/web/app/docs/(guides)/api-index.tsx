// /docs/api — designed index over the live operation pages: every endpoint,
// grouped by resource, with method chips. Data comes straight from the same
// source the sidebar uses, so it can never list a dead endpoint.
import Link from 'next/link';
import { source } from '@/lib/source';

const METHOD_ORDER = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const GROUP_TITLES: Record<string, string> = {
  sandboxes: 'Sandboxes',
  files: 'Files',
  templates: 'Templates',
  webhooks: 'Webhooks',
  inference: 'Inference',
  platform: 'Platform',
};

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
    ([a], [b]) =>
      (Object.keys(GROUP_TITLES).indexOf(a) + 99) - (Object.keys(GROUP_TITLES).indexOf(b) + 99) ||
      a.localeCompare(b),
  );

  return (
    <main className="pt-index">
      <header className="pt-index-hero">
        <div className="pt-index-eyebrow">API Reference</div>
        <h1 className="pt-index-title">API reference</h1>
        <p className="pt-index-lede">
          Every endpoint of the Platinum REST API, generated from the OpenAPI spec. Open any
          operation and send a real request from the playground.
        </p>
      </header>

      {ordered.map(([key, list]) => (
        <section key={key} className="pt-index-section">
          <div className="pt-index-label">
            <span>{GROUP_TITLES[key] ?? key}</span>
            <span className="pt-index-rule" aria-hidden />
            <span className="pt-api-count">{list.length}</span>
          </div>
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
