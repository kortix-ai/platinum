// /blog: every published post, newest first, on a hairline grid: the newest across the top, the rest three to a row.
// Each card is its cover, topic, date, author, reading time, title and description. Posts are apps/web/blog/<slug>.md
// (authoring guide: blog/README.md). With no published post this is the site's 404, as are the feed and the cards.
import { BlogCover, BlogShell } from './shell';
import { posts } from '@/lib/blog-source';
import { blogCover } from '@/lib/blog-covers';
import { blogIndexJsonLd, blogIndexMetadata, formatDate, jsonLdScript, readingMinutes, requirePosts } from '@/lib/blog';
import { BLOG_RSS_PATH } from '@/lib/blog-routes';
import { SITE_ORIGIN } from '@/lib/site';
import type { Metadata } from 'next';

export const metadata: Metadata = blogIndexMetadata(SITE_ORIGIN);

export default async function BlogIndex() {
  const list = requirePosts(posts);
  const minutes = await Promise.all(list.map(async (p) => readingMinutes(await p.entry.getText('raw'))));
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(blogIndexJsonLd(list, SITE_ORIGIN)) }} />
      <div className="pt-blog-head">
        <div>
          <h1 className="pt-hero-h1 pt-metal">Notes from the team.</h1>
          <p className="pt-blog-lead">How Platinum is built and run: sandboxes, storage, networking and the numbers behind them.</p>
        </div>
        <a className="pt-blog-feed" href={BLOG_RSS_PATH}><RssIcon />RSS feed</a>
      </div>
      <ol className="pt-blog-grid">
        {list.map((p, i) => (
          <li key={p.slug} className={i === 0 ? 'pt-blog-card pt-blog-card-lead' : 'pt-blog-card'}>
            <div className="pt-blog-card-cover"><BlogCover post={p} priority={i === 0} /></div>
            <div className="pt-blog-card-body">
              <p className="pt-label pt-blog-topic">{blogCover(p).label}</p>
              <p className="pt-blog-card-meta tabular-nums">
                <time dateTime={p.date}>{formatDate(p.date)}</time>
                <span>{p.author}</span>
                <span>{minutes[i]} min read</span>
              </p>
              <h2><a href={p.url}>{p.title}</a></h2>
              <p className="pt-blog-card-desc">{p.description}</p>
            </div>
          </li>
        ))}
      </ol>
    </BlogShell>
  );
}

/** The RSS mark: two arcs and the source point, drawn as a square (the brand has no round dots). */
function RssIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true" focusable="false">
      <path d="M4 11a9 9 0 0 1 9 9" />
      <path d="M4 4a16 16 0 0 1 16 16" />
      <rect x="4" y="18" width="2.5" height="2.5" fill="currentColor" stroke="none" />
    </svg>
  );
}
