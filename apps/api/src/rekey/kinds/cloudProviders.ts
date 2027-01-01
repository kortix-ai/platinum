// What the platform signs in to a provider of machines with.
import { cloudProviders as t } from '../../db/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ secrets: EncryptedSecret }>({
  name: 'cloud-providers', places: ['cloud_providers.secrets_enc'], scope: 'global', table: t, id: t.id,
  columns: { secrets: t.secretsEnc }, sealed: ['secrets'],
  again: (r, again) => ({ secrets: again(r.secrets) }),
});
