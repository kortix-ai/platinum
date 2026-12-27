// The name of the app that shows one pull request of another app:
//
//   <the app's slug>-pr-<number>-<8 hex>
//
// It is an address, so one DNS label of at most 63 characters. The slug gives
// way to that, never the ending: the ending is what tells two previews apart,
// and what the create route keeps free (api/apps.ts), so that nobody can hold
// a name a preview is going to need.
import { createHash } from 'node:crypto';

const LABEL_MAX = 63;

export function previewSlug(app: { id: string; slug: string }, pullRequest: number): string {
  // Two long slugs can be cut to the same one, so the app is in the ending too.
  const which = createHash('sha256').update(`${app.id} ${pullRequest}`).digest('hex').slice(0, 8);
  const ending = `-pr-${pullRequest}-${which}`;
  return app.slug.slice(0, LABEL_MAX - ending.length).replace(/-+$/, '') + ending;
}

/** Whether a name ends the way a preview's does. */
export const isPreviewSlug = (slug: string): boolean => /-pr-[1-9]\d*-[0-9a-f]{8}$/.test(slug);
