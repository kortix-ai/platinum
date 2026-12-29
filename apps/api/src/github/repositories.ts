// The repositories of a GitHub App installation, read whole: all that it
// holds, and which of them a person administers. Shared by every feature that
// links installations; each passes its own tokens and user agent in.

import { GitHubError, callGitHub } from './client';

/** The most GitHub puts on one page of a list. */
export const PAGE = 100;
/** 50 pages: a list longer than this is refused, never cut. */
export const MAX_REPOS = 50 * PAGE;

export type GhRepo = {
  id: number; full_name: string; private: boolean; default_branch?: string;
  owner?: { id: number; type?: string };
  permissions?: { admin?: boolean };
};

/**
 * Every repository of a paged list, or a GitHubError: what is not in this list
 * loses its grant (runners/service.ts applyGrant), and who may link an
 * installation is read from it, so part of one is never returned.
 * Every page must count the same total: a repository added or removed while
 * the pages are read moves others across them, and the list is read once more.
 */
async function paged(path: string, token: string, userAgent: string): Promise<GhRepo[]> {
  const incomplete = (why: string) => new GitHubError(502, `GitHub's list of repositories could not be used: ${why}`);
  read: for (let again = false; ; again = true) {
    const out: GhRepo[] = [];
    let total: number | null = null;
    for (let page = 1; ; page++) {
      const r = await callGitHub(`${path}?per_page=${PAGE}&page=${page}`, token, { userAgent });
      const batch: GhRepo[] = r?.repositories;
      if (!Array.isArray(batch) || !batch.every((x) => Number.isSafeInteger(x?.id) && typeof x.full_name === 'string')) throw incomplete(`page ${page} has no valid list`);
      if (!Number.isSafeInteger(r.total_count) || r.total_count < 0) throw incomplete(`page ${page} does not say how many there are`);
      if (total !== null && r.total_count !== total) {
        if (again) throw incomplete('it kept changing while it was read');
        continue read;
      }
      total = r.total_count as number;
      if (total > MAX_REPOS) throw incomplete(`it has ${total}, and at most ${MAX_REPOS} are read`);
      out.push(...batch);
      if (batch.length === PAGE && out.length < total) continue;
      if (out.length !== total) throw incomplete(`it has ${out.length} of ${total}`);
      if (new Set(out.map((x) => x.id)).size !== total || new Set(out.map((x) => x.full_name.toLowerCase())).size !== total) throw incomplete('it names one twice');
      return out;
    }
  }
}

/** Every repository the installation holds, asked with a token of its own. Throws GitHubError when that is not the whole list. */
export const installationRepos = (token: string, userAgent: string): Promise<GhRepo[]> =>
  paged('/installation/repositories', token, userAgent);

/** Ids of the installation's repositories that the token's user administers. Throws GitHubError when GitHub does not list them whole. */
export async function administeredRepoIds(userToken: string, installationId: number, userAgent: string): Promise<Set<number>> {
  const repos = await paged(`/user/installations/${installationId}/repositories`, userToken, userAgent);
  return new Set(repos.filter((r) => r.permissions?.admin).map((r) => r.id));
}
