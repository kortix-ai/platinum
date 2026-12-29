// The token of a repository that an app has by itself, or the password of its image's registry (apps/imageLogin.ts), inside of
// its source. What an app is made from is compared with what its release was by value, and an image by its name alone
// (apps/env.ts sameSource), so to seal either again is no edit.
import { apps } from '../../apps/schema';
import type { AppSource } from '../../apps/schema';
import { type Again, kind } from '../rekey';

/** The source with its token sealed again. Most have none: a public repository or image, a connection, or uploaded files. */
export const sourceAgain = (s: AppSource, again: Again): AppSource =>
  (!s || typeof s !== 'object' ? again(s as any) : 'token_enc' in s ? { ...s, token_enc: again(s.token_enc) } : s);

export default kind<{ source: AppSource }>({
  name: 'app-source', places: ['apps.source'], scope: 'global', table: apps, id: apps.id,
  columns: { source: apps.source }, sealed: ['source'],
  again: ({ source }, again) => ({ source: sourceAgain(source, again) }),
});
