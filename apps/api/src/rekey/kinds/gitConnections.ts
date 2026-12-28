// The token of a connection to a code host that an organization shares among its apps. Only one made with a token has any:
// one of an installed app gets a new token each time, and an old row of that kind has an empty object here.
import { gitConnections } from '../../apps/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ of: string; token?: EncryptedSecret }>({
  name: 'git-connections', places: ['git_connections.token_enc'], scope: 'regional', table: gitConnections, id: gitConnections.id,
  columns: { of: gitConnections.kind, token: gitConnections.tokenEnc }, sealed: ['token'],
  again: ({ of, token }, again) => (of === 'github_app_installation' && token && !Object.keys(token).length ? {} : { token: again(token) }),
});
