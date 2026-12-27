// Who may connect an installation of the GitHub App: someone who administers every repository it holds, as for linking
// runners (runners/service.ts verifyInstaller). A connection opens them all.

import { MAX_REPOS, administeredRepoIds, installationRepos } from '../github/repositories';
import { UA, mintInstallationToken } from './github';

/**
 * Why the GitHub user behind `userToken` may not connect this installation, in words for the page they are on; null when
 * they may. Both lists count only when they are whole, so GitHub not answering is a reason too.
 */
export async function installerRefusal(userToken: string, installationId: number): Promise<string | null> {
  const lists = await Promise.all([
    mintInstallationToken(installationId).then((token) => installationRepos(token, UA)),
    administeredRepoIds(userToken, installationId, UA),
  ]).catch((e) => { console.warn(`[apps] GitHub installation ${installationId} is not connected: ${e?.message ?? e}`); return null; });
  if (!lists) return `GitHub did not list every repository of this installation, so it was not connected. Connect again from Platinum in a few minutes. An installation that is suspended, or that holds more than ${MAX_REPOS} repositories, cannot be connected.`;
  const [held, mine] = lists;
  if (!held.length) return 'This installation holds no repositories yet. Choose some on GitHub, then connect again from Platinum.';
  const others = held.filter((r) => !mine.has(r.id)).length;
  return others ? `Your GitHub account is not an admin of ${others} of the ${held.length} repositories this installation holds. An owner of the GitHub account it is installed on has to connect it.` : null;
}
