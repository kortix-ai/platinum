// "Last updated Nov 18, 2026" under a docs page's title: the same date as the page's TechArticle dateModified
// and its sitemap <lastmod> (lib/docs-seo.ts). Google asks for a visible, labelled date that matches the
// structured one. No date known, no line.
import { formatUpdated } from '../lib/docs-seo';

export function LastUpdated({ iso }: { iso?: string }) {
  if (!iso) return null;
  return (
    <p className="pt-updated">
      Last updated <time dateTime={iso}>{formatUpdated(iso)}</time>
    </p>
  );
}
