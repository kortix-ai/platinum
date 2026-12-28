// Deploys on push, only for what an app is made from (apps.watch_paths): in a repository with several apps, a push that
// touches none of the folders and files its owner named does not deploy it. None named: every push deploys.
//
// A push is left out only when all it changed is known. When that is in doubt, it deploys.
import { z } from 'zod';
import type { DeployCommit, SkippedPush } from './schema';

/** GitHub names at most this many commits in a push, and leaves files out of a commit that has very many. */
const COMMITS_NAMED = 2048, FILES_NAMED = 300;

/** A folder or a file, as the repository has it: `apps/web`. `/apps/web/` and `apps/web/**` are ways to say the same. */
const WatchPath = z.string().max(200).transform((said) => said.trim().replace(/^(\.?\/)+/, '').replace(/(\/\*\*)?\/*$/, ''))
  .refine((p) => p !== '' && p !== '.' && p !== '**', 'name a folder or a file of the repository; leave the list empty to deploy on every push')
  .refine((p) => !p.startsWith('!') && !p.includes('*'), 'name a folder or a file, without a pattern: a folder is all that is in it')
  .refine((p) => !p.split('/').some((part) => part === '..' || part === ''), 'name it from the top of the repository, like apps/web');
export const WatchPathsZ = z.array(WatchPath).max(20).transform((paths) => [...new Set(paths)]).optional();

/** The files that a push changed, or null when the delivery does not say all of them. */
export function pushedFiles(payload: any): string[] | null {
  const { commits, after } = payload ?? {};
  // A forced push is told by its own commits, not by what it took away.
  if (payload?.forced !== false || !Array.isArray(commits) || commits.length >= COMMITS_NAMED || !commits.some((c) => c?.id === after)) return null;
  const files = new Set<string>();
  for (const c of commits) {
    const named = [c?.added, c?.removed, c?.modified];
    if (!named.every(Array.isArray) || named.flat().length >= FILES_NAMED) return null;
    for (const f of named.flat()) files.add(String(f));
  }
  return [...files];
}

const watched = (paths: string[], file: string) => paths.some((p) => file === p || file.startsWith(`${p}/`));

/**
 * The push as it is noted on the app when it is not deployed, or null when it is. `release`: the commit the app runs or
 * is about to. The push has to begin there, or where the last one that was left out ended: else there are changes
 * between the two that nobody looked at. One with no file in it was made to deploy.
 */
export function skips(app: { watchPaths: string[] | null; skippedPush: SkippedPush | null }, payload: any, commit: DeployCommit, release: string | undefined): SkippedPush | null {
  if (!app.watchPaths?.length || !release || commit.sha !== payload?.after) return null;
  const last = app.skippedPush?.release === release ? app.skippedPush : null;
  // Told twice of one push, by the App and by a webhook of the repository.
  if (last?.sha === commit.sha) return last;
  if (payload.before !== release && payload.before !== last?.sha) return null;
  const files = pushedFiles(payload);
  if (!files?.length || files.some((f) => watched(app.watchPaths!, f))) return null;
  return { sha: commit.sha, message: commit.message?.split('\n')[0]!.slice(0, 200) ?? null, author: commit.author, files: files.length, at: new Date().toISOString(), release };
}
