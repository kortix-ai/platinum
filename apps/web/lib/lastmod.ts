// The build's last-modified dates (content/lastmod.json, written from git by scripts/sync-docs.mjs before every
// dev, build and typecheck). Imported, not read from disk, so the dates are part of the server bundle: Vercel and
// the console image serve them without the repository.
import data from '@/content/lastmod.json';
import type { LastmodManifest } from '@/lib/docs-seo';

export const LASTMOD = data as unknown as LastmodManifest;
