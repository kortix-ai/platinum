// The private half of the keys that an organization's browsers sign their requests with. Sealed under the org and the key's
// own name, which is made from its public half and stays. Two organizations can have brought the same key.
import { sql } from 'drizzle-orm';
import { browserSigningKeys as t } from '../../browsers/schema';
import { keyAad } from '../../browsers/signingKeys';
import type { EncryptedSecretV2 } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ org: string; kid: string; key: EncryptedSecretV2 }>({
  name: 'browser-signing-keys', places: ['browser_signing_keys.private_key_enc'], scope: 'global', table: t, id: sql<string>`(${t.orgId} || '/' || ${t.kid})`,
  columns: { org: t.orgId, kid: t.kid, key: t.privateKeyEnc }, sealed: ['key'],
  again: (r, again) => ({ key: again(r.key, keyAad(r.org, r.kid)) }),
});
