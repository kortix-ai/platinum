// The token of a repository that an app has by itself, inside of its source. What an app builds from is compared with what
// its release was made from by value (apps/env.ts sameSource), so to seal a token again is no edit.
import { apps } from '../../apps/schema';
import type { AppSource } from '../../apps/schema';
import { type Again, kind } from '../rekey';

/** The source with its token sealed again. Most have none: another kind of source, a public repository, or a connection. */
export const sourceAgain = (s: AppSource, again: Again): AppSource =>
  (!s || typeof s !== 'object' ? again(s as any) : 'token_enc' in s ? { ...s, token_enc: again(s.token_enc) } : s);

export default kind<{ source: AppSource }>({
  name: 'app-source', places: ['apps.source'], scope: 'global', table: apps, id: apps.id,
  columns: { source: apps.source }, sealed: ['source'],
  again: ({ source }, again) => ({ source: sourceAgain(source, again) }),
});
