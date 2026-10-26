import { source } from '@/lib/source';
import { notFound } from 'next/navigation';
import { ImageResponse } from 'next/og';
import { markPathAt } from '@/app/brand/_kit/wordmark-geometry.mjs';
import { SYNC_CAP, SYNC_PATH, SYNC_WIDTH } from '@/app/brand/_kit/syncopate-wordmark.mjs';

// Branded per-page Open Graph image (1200x630). One handler serves every docs
// page — guides and the OpenAPI-derived /docs/api/* virtual pages alike —
// keyed by the same slug array fumadocs uses everywhere else. Fonts are the
// ones next/og embeds by default, so this stays fully self-contained (no
// remote font fetch at request time).

export const runtime = 'nodejs';

// Brand palette.
const BG = '#0a0a0c';
const TITLE = '#f5f5f4';
const MUTED = 'rgba(245,245,244,0.62)';
const ACCENT = '#a78bfa';

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ slug?: string[] }> },
) {
  const { slug } = await params;
  const page = source.getPage(slug);
  if (!page) notFound();

  const data = page.data as { title?: string; description?: string };
  const title = clamp(data.title?.trim() || (slug ?? []).join('/') || 'Documentation', 80);
  const description = data.description ? clamp(data.description.trim(), 160) : '';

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
          // Faint purple wash in the top-left for depth.
          backgroundImage: `radial-gradient(900px 500px at 8% -10%, rgba(167,139,250,0.16), transparent 60%)`,
        }}
      >
        {/* Wordmark row: the brand lockup (face-centred mark + outlined Syncopate) */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '18px' }}>
          <svg width="44" height="44" viewBox="0 0 24 24">
            <path d={markPathAt(0, 0, 24)} fill={TITLE} fillRule="evenodd" />
          </svg>
          <svg width={(30 * SYNC_WIDTH) / SYNC_CAP} height="30" viewBox={`0 0 ${SYNC_WIDTH} ${SYNC_CAP}`} style={{ marginLeft: '10px' }}>
            <path d={SYNC_PATH} fill={TITLE} />
          </svg>
          <div
            style={{
              display: 'flex',
              fontSize: '30px',
              letterSpacing: '4px',
              color: ACCENT,
            }}
          >
            / Documentation
          </div>
        </div>

        {/* Title + description, pushed toward the vertical center */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginTop: 'auto',
            marginBottom: 'auto',
          }}
        >
          <div
            style={{
              display: 'flex',
              fontSize: title.length > 42 ? '68px' : '84px',
              lineHeight: 1.05,
              fontWeight: 800,
              letterSpacing: '-1px',
              color: TITLE,
            }}
          >
            {title}
          </div>
          {description ? (
            <div
              style={{
                display: 'flex',
                marginTop: '28px',
                fontSize: '34px',
                lineHeight: 1.35,
                color: MUTED,
                maxWidth: '900px',
              }}
            >
              {description}
            </div>
          ) : null}
        </div>

        {/* Purple accent bar pinned to the bottom */}
        <div
          style={{
            display: 'flex',
            height: '14px',
            width: '100%',
            borderRadius: '14px',
            background: `linear-gradient(90deg, ${ACCENT} 0%, rgba(167,139,250,0.15) 100%)`,
          }}
        />
      </div>
    ),
    { width: 1200, height: 630 },
  );
}

export function generateStaticParams() {
  return source.generateParams();
}
