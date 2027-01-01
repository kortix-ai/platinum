// /blog: every published post, newest first, on the landing's cell grid (app/_landing/grid.css): rows of gutter ·
// content · gutter, rounded cells 1 px apart. The head (eyebrow + heading), the newest post as a two-cell feature
// (cover left, words right), a row of topic tabs, then the rest three to a row. The tabs filter the grid by tag
// (blog-filter.tsx). Posts are apps/web/blog/<slug>.md (authoring guide: blog/README.md). With no published post this
// is the site's 404, as are the feed and the cards.
import { BlogCover, BlogShell } from './shell';
import { BlogFilter } from './blog-filter';
import CtaRow from '../_landing/cta-row';
import { Row } from './blog-row';
import { listedPosts, posts } from '@/lib/blog-source';
import { blogIndexJsonLd, blogIndexMetadata, formatDate, jsonLdScript, requirePosts } from '@/lib/blog';
import { SITE_ORIGIN } from '@/lib/site';
import type { Metadata } from 'next';

export const metadata: Metadata = blogIndexMetadata(SITE_ORIGIN);

type Post = (typeof listedPosts)[number];

/** The topics the tabs offer: the most used tags, at most seven, most used first. */
function topTags(list: readonly Post[]): string[] {
  const count = new Map<string, number>();
  for (const p of list) for (const t of p.tags) count.set(t, (count.get(t) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 7).map(([t]) => t);
}

function Byline({ post }: { post: Post }) {
  return (
    <div className="pt-bl-foot">
      <div className="pt-bl-author">
        <span className="pt-bl-mark" aria-hidden />
        <span className="pt-bl-author-name">{post.author}</span>
      </div>
      <span className="pt-bl-read" aria-label={`Read ${post.title}`}>
        Read
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true" focusable="false">
          <path d="M6 4l4 4-4 4" />
        </svg>
      </span>
    </div>
  );
}

function Card({ post }: { post: Post }) {
  return (
    <article className="pt-bl-card sx-hover">
      <div className="pt-bl-img pt-bl-img-video"><BlogCover post={post} motion="hover" /></div>
      <time className="pt-bl-time" dateTime={post.date}>{formatDate(post.date)}</time>
      <h3 className="pt-bl-h3"><a className="pt-bl-link" href={post.url}>{post.title}</a></h3>
      <p className="pt-bl-desc">{post.description}</p>
      <Byline post={post} />
    </article>
  );
}

export default function BlogIndex() {
  // People see the listed posts; the structured data names every published post, so crawlers and agents get the
  // whole blog (no hidden links: hidden text reads as cloaking).
  const list = requirePosts(listedPosts);
  const lead = list[0];
  return (
    <BlogShell>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLdScript(blogIndexJsonLd(posts, SITE_ORIGIN)) }} />
      <Row wide>
        <div className="pl-cell">
          <div className="pt-bl-head">
            <span className="pt-eyebrow">Blog</span>
            <h1 className="pt-section-h">News, insights and more from <strong>Platinum</strong></h1>
          </div>
        </div>
      </Row>

      <Row>
        <article className="pt-bl-lead">
          <div className="pl-cell pt-bl-lead-art">
            <div className="pt-bl-img"><BlogCover post={lead} priority /></div>
          </div>
          <div className="pl-cell pt-bl-lead-body">
            <time className="pt-bl-time" dateTime={lead.date}>{formatDate(lead.date)}</time>
            <h2 className="pt-bl-h2"><a className="pt-bl-link" href={lead.url}>{lead.title}</a></h2>
            <p className="pt-bl-desc">{lead.description}</p>
            <Byline post={lead} />
          </div>
        </article>
      </Row>

      <BlogFilter
        tabs={topTags(list)}
        items={list.map((p, i) => ({ tags: p.tags, featured: i === 0, card: <Card post={p} /> }))}
      />

      <CtaRow
        eyebrow="Platinum"
        title={<>The full-stack <strong>agent cloud.</strong></>}
        lead="Sandboxes, volumes, browsers, CI runners and an AI gateway, on one API. Use our cloud, or run it on your own bare metal."
        primary={{ label: 'Start building', href: '/dashboard?ref=blog' }}
        secondary={{ label: 'Read the docs', href: '/docs' }}
      />
    </BlogShell>
  );
}
