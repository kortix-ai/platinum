// The token of a connection to a code host that an organization shares among its apps. One of an installed app needs none, as
// it gets a new one each time: nothing or an empty object is right there. Any other one without is unreadable, and so is
// whatever else is no sealed value. What can be opened is sealed again in both, also where nobody uses it: left alone, it
// would keep the previous key for ever.
import { gitConnections } from '../../apps/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

const none = (v: unknown): boolean => !!v && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length;
export default kind<{ of: string; token?: EncryptedSecret }>({
  name: 'git-connections', places: ['git_connections.token_enc'], scope: 'regional', table: gitConnections, id: gitConnections.id,
  columns: { of: gitConnections.kind, token: gitConnections.tokenEnc }, sealed: ['token'], all: true,
  again: ({ of, token }, again) => {
    if (of === 'github_app_installation' && (token === undefined || none(token))) return {};
    const sealed = again(token ?? (null as never));
    return token === undefined ? {} : { token: sealed };   // nothing is only counted: null in its place would be a change
  },
});
