// The password or token that opens an app's URL (apps/access.ts). What it is and what it is sealed as are never compared
// but by content (accessRule), so a new sealing signs nobody out.
import { apps } from '../../apps/schema';
import type { EncryptedSecret } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ secret: EncryptedSecret | null }>({
  name: 'app-access', places: ['apps.access_secret_enc'], scope: 'global', table: apps, id: apps.id,
  columns: { secret: apps.accessSecretEnc }, sealed: ['secret'],
  again: (row, again) => ({ secret: row.secret && again(row.secret) }),
});
