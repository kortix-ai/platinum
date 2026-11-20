import { getPost, posts } from '@/lib/blog-source';
import { BLOG_TITLE, blogOgParams, formatDate } from '@/lib/blog';
import { notFound } from 'next/navigation';
import { ImageResponse } from 'next/og';

// Branded Open Graph card (1200x630) for the blog, the docs-og pattern (app/docs-og/[[...slug]]/route.tsx):
// /blog-og is the index card, /blog-og/<slug> one post's (its title, description, date and author). Written at
// build for every published post; anything else, and everything while no post is published, is a 404. Fonts are
// the ones next/og embeds, so nothing is fetched at request time.

export const runtime = 'nodejs';
export const dynamicParams = false;

// Brand palette (docs-og's).
const BG = '#0a0a0c';
const TITLE = '#f5f5f4';
const MUTED = 'rgba(245,245,244,0.62)';
const ACCENT = '#a78bfa';

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export async function GET(_req: Request, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  if (posts.length === 0 || slug.length > 1) notFound();
  const post = slug.length ? getPost(slug[0]) : undefined;
  if (slug.length && !post) notFound();

  const title = clamp(post ? post.title : 'Notes from the team.', 90);
  const description = clamp(post ? post.description : `${BLOG_TITLE}: how Platinum is built and run.`, 170);
  const byline = post ? `${formatDate(post.date)} · ${post.author}` : `${posts.length} post${posts.length === 1 ? '' : 's'}`;

  return new ImageResponse(
    (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          height: '100%',
          backgroundColor: BG,
          color: TITLE,
          padding: '72px 80px',
          fontFamily: 'monospace',
          backgroundImage: `radial-gradient(900px 500px at 8% -10%, rgba(167,139,250,0.16), transparent 60%)`,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '18px' }}>
          {/* the mark is a square, never a dot */}
          <div style={{ display: 'flex', width: '20px', height: '20px', backgroundColor: TITLE }} />
          <div style={{ display: 'flex', fontSize: '30px', fontWeight: 700, letterSpacing: '10px', color: TITLE }}>PLATINUM</div>
          <div style={{ display: 'flex', fontSize: '30px', letterSpacing: '4px', color: ACCENT }}>/ Blog</div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', marginTop: 'auto', marginBottom: 'auto' }}>
          <div
            style={{
              display: 'flex',
              fontSize: title.length > 48 ? '62px' : '78px',
              lineHeight: 1.08,
              fontWeight: 800,
              letterSpacing: '-1px',
              color: TITLE,
            }}
          >
            {title}
          </div>
          <div style={{ display: 'flex', marginTop: '26px', fontSize: '31px', lineHeight: 1.35, color: MUTED, maxWidth: '980px' }}>
            {description}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <div style={{ display: 'flex', fontSize: '26px', letterSpacing: '2px', color: MUTED }}>{byline}</div>
          <div style={{ display: 'flex', fontSize: '26px', letterSpacing: '2px', color: MUTED }}>platinum.dev/blog</div>
        </div>
        <div
          style={{
            display: 'flex',
            marginTop: '22px',
            height: '14px',
            width: '100%',
            background: `linear-gradient(90deg, ${ACCENT} 0%, rgba(167,139,250,0.15) 100%)`,
          }}
        />
      </div>
    ),
    { width: 1200, height: 630 },
  );
}

export function generateStaticParams() {
  return blogOgParams(posts);
}
