// The user name, password and one-time code secret of a stored login. Sealed under the org, the credential and where its
// password may go, all of the same row, so a row that was given other origins past the API opens with no key.
import { credentialAad } from '../../browsers/credentials';
import { browserCredentials as t } from '../../browsers/schema';
import type { EncryptedSecretV2 } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ org: string; id: string; origins: string[]; login: string | null; secret: EncryptedSecretV2 }>({
  name: 'browser-credentials', places: ['browser_credentials.secret_enc'], scope: 'global', table: t, id: t.id,
  columns: { org: t.orgId, id: t.id, origins: t.origins, login: t.loginUrl, secret: t.secretEnc }, sealed: ['secret'],
  again: (r, again) => ({ secret: again(r.secret, credentialAad(r.org, r.id, r.origins, r.login)) }),
});
