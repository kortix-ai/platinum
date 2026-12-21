// The front matter every post in apps/web/blog/<slug>.md carries. source.config.ts validates each post with it
// at build (fumadocs-mdx), so a post with a missing field, a bad date or an image without alt text fails the
// build with the file and the field named, instead of rendering half a page. The authoring guide is
// apps/web/blog/README.md.
import { z } from 'zod';
import { OG_ARTS } from './og-copy';

/** A slug is the file name: lowercase words joined by single hyphens (`fork-a-sandbox.md` → /blog/fork-a-sandbox). */
export const BLOG_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const isRealDay = (v: string) => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

// A real calendar day as YYYY-MM-DD. fumadocs-mdx parses front matter with js-yaml 5, which keeps an unquoted
// 2026-11-18 a string; a YAML parser with the timestamp type would hand over a Date, so that is accepted too.
const day = z
  .union([z.string(), z.date()])
  .transform((v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v.trim()))
  // 2026-13-01 matches the pattern but is an Invalid Date, whose toISOString() throws a RangeError: check the time first,
  // so a bad month is the named field error, not a crashed build.
  .refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && isRealDay(v), {
    message: 'date must be a calendar day written YYYY-MM-DD',
  });

// A file under apps/web/public, by its site path: /blog/<slug>/cover.png. No scheme, no host, no "..".
const publicImage = z
  .string()
  .regex(/^\/(?!\/)(?!.*\.\.)[A-Za-z0-9._/-]+\.(?:png|jpe?g|webp|avif|gif|svg)$/, {
    message: 'image must be a path under apps/web/public, e.g. /blog/<slug>/cover.png',
  });

export const blogFrontmatterSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    description: z.string().trim().min(1).max(300),
    date: day,
    // The day a refresh last changed the post. It feeds dateModified, the sitemap's lastmod and the visible
    // "Updated" date; leave it out until the post really changes.
    updated: day.optional(),
    author: z.string().trim().min(1),
    tags: z.array(z.string().trim().min(1)),
    image: publicImage.optional(),
    imageAlt: z.string().trim().min(1).optional(),
    // The voxel piece on the generated cover (lib/blog-covers.ts), when the table's choice does not fit. A post with
    // its own `image` shows that file instead.
    cover: z.enum(OG_ARTS).optional(),
    draft: z.boolean().default(false),
    // Listing is opt-in (owner call, 2026-12-14): every published post is indexed and machine-readable (its page,
    // sitemap row, llms.txt line, feed item and the /blog structured data), but only a post with `listed: true` is
    // shown to people on /blog and in the newer/older links. A person decides what is listed.
    listed: z.boolean().default(false),
    // Retired: listing is opt-in now (`listed`). Still accepted so an older post's front matter builds; no effect.
    unlisted: z.boolean().optional(),
  })
  .strict()
  .refine((m) => !m.image || m.imageAlt, { message: 'image needs imageAlt: the text a screen reader says for it', path: ['imageAlt'] })
  .refine((m) => !m.updated || m.updated >= m.date, { message: 'updated must be on or after date', path: ['updated'] });

export type BlogFrontmatter = z.output<typeof blogFrontmatterSchema>;
