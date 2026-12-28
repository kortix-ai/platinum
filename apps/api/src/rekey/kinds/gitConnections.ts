// The token of a connection to a code host that an organization shares among its apps. One of an installed app has none, as
// it gets a new one each time: there is nothing here, or an empty object. Any other one without is unreadable, and so is
// whatever else is here.
import { gitConnections } from '../../apps/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

const none = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length;
export default kind<{ of: string; token?: EncryptedSecret }>({
  name: 'git-connections', places: ['git_connections.token_enc'], scope: 'regional', table: gitConnections, id: gitConnections.id,
  columns: { of: gitConnections.kind, token: gitConnections.tokenEnc }, sealed: ['token'], all: true,
  again: ({ of, token }, again) => (of === 'github_app_installation' && (token === undefined || none(token)) ? {} : { token: again(token ?? (null as never)) }),
});
