// /blog: every published post, newest first (title, date, description, tags). Posts are apps/web/blog/<slug>.md
// (authoring guide: blog/README.md). With no published post this is the site's 404, as are the feed and the cards.
import { BlogShell } from './shell';
import { posts } from '@/lib/blog-source';
import { blogIndexJsonLd, blogIndexMetadata, formatDate, jsonLdScript, requirePosts } from '@/lib/blog';
import { BLOG_RSS_PATH } from '@/lib/blog-routes';
import { SITE_ORIGIN } from '@/lib/site';
import type { Metadata } from 'next';

export const metadata: Metadata = blogIndexMetadata(SITE_ORIGIN);

export default function BlogIndex() {
  const list = requirePosts(posts);
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(blogIndexJsonLd(list, SITE_ORIGIN)) }} />
      <div className="pt-band"><span className="pt-label">Blog</span></div>
      <h1 className="pt-hero-h1 pt-metal">Notes from the team.</h1>
      <p className="pt-blog-lead">How Platinum is built and run: sandboxes, storage, networking and the numbers behind them.</p>
      <a className="pt-cta-quiet pt-blog-feed" href={BLOG_RSS_PATH}>Subscribe with RSS →</a>
      <ol className="pt-blog-list">
        {list.map((p) => (
          <li key={p.slug} className="pt-blog-item">
            <time className="pt-blog-date tabular-nums" dateTime={p.date}>{formatDate(p.date)}</time>
            <div>
              <h2><a href={p.url}>{p.title}</a></h2>
              <p>{p.description}</p>
              {p.tags.length ? (
                <ul className="pt-blog-tags" aria-label="Tags">
                  {p.tags.map((t) => <li key={t}>{t}</li>)}
                </ul>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </BlogShell>
  );
}
