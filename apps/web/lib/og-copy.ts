// The words on the share images, apart from the drawing code in lib/og-card.tsx so the
// root layout can name the master image without importing next/og.

export const OG_SIZE = { width: 1200, height: 630 } as const;

/** The master headline. Pending founder sign-off: change it here and every card and alt text that uses it follows. */
export const OG_HEADLINE = 'The AI cloud you can run yourself.';

/** The master cover (app/og/[[...slug]]/route.tsx); /aec-cover.png is the same picture as a static file. */
export const OG_MASTER_IMAGE = { url: '/og', ...OG_SIZE, alt: `Platinum. ${OG_HEADLINE}` };
/**
 * The master cover, animated (public/og.gif, scripts/build-og-gif.py). It goes first in og:image, so the places that
 * play a GIF (Discord, Telegram, iMessage, Facebook) play it; the still /og PNG follows as the fallback, and X keeps
 * the PNG, since it shows a GIF's first frame only.
 */
export const OG_MASTER_GIF = { url: '/og.gif', ...OG_SIZE, type: 'image/gif', alt: `Platinum. ${OG_HEADLINE}` };

/** The existing voxel pieces a card or a blog cover may show (public/brand/voxel/platinum-voxel-<id>-<dark|light>.svg). */
export const OG_ARTS = [
  'isolate', 'pause', 'fork', 'boot', 'scale', 'hallmark',
  'coding-agents', 'code-interpreter', 'evaluations', 'data-analysis', 'research-agents', 'vibe-coding',
] as const;
export type OgArt = (typeof OG_ARTS)[number];

/**
 * The five product covers, in brand order, each with its one-liner. The art is the existing voxel piece
 * closest to each product's planned drawing, until those drawings exist: Sandboxes is the isolate piece
 * the spec describes; Volumes the fork (versions that share a base); Runners the one-to-many fan-out (a job
 * matrix); AI Gateway the prompt cube with its output leaving; Browsers the cube with a browser window.
 * "OpenAI‑compatible" holds a non-breaking hyphen (U+2011) so the line never breaks inside the name.
 */
export const OG_PRODUCTS = [
  { slug: 'sandboxes', name: 'Sandboxes', line: 'A microVM per agent that stops, resumes and forks without losing its place.', art: 'isolate' },
  { slug: 'volumes', name: 'Volumes', line: 'Versioned disks that outlive every machine and roll back to any commit.', art: 'fork' },
  { slug: 'runners', name: 'Runners', line: 'Change one runs-on: line. Pay about half per CI minute.', art: 'evaluations' },
  { slug: 'inference', name: 'AI Gateway', line: 'Open models over an OpenAI‑compatible API, billed from the same credits.', art: 'code-interpreter' },
  { slug: 'browsers', name: 'Browsers', line: 'Headless Chromium that stays signed in between runs.', art: 'vibe-coding' },
] as const satisfies readonly { slug: string; name: string; line: string; art: OgArt }[];
export type OgProduct = (typeof OG_PRODUCTS)[number];

/** A product cover's descriptor, for a product page's metadata once those pages exist. */
export const ogProductImage = (p: OgProduct) => ({ url: `/og/${p.slug}`, ...OG_SIZE, alt: `Platinum ${p.name}. ${p.line}` });
