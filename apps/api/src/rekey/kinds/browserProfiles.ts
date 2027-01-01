// What a saved browser profile is signed in with: its state, or, of a full profile, the key of each archive it keeps. An
// archive itself is not touched: it is sealed under a key of its own, and only that key is under this one. Each version is
// sealed under its org, profile and number, and `kid` beside it names the key it is under.
import { type ArchiveVersion, archiveAad } from '../../browsers/profileArchive';
import { profileAad } from '../../browsers/profiles';
import { browserProfiles as t } from '../../browsers/schema';
import { type EncryptedSecretV2, secretsKeyId } from '../../secrets';
import { type Again, kind } from '../rekey';

type Row = { org: string; id: string; state?: EncryptedSecretV2; archives: ArchiveVersion[] };
function versionAgain(r: Row, a: ArchiveVersion, again: Again): ArchiveVersion {
  if (!a || typeof a !== 'object') return again(a as any);
  const dek = again(a.dek ?? (null as never), archiveAad(r.org, r.id, a.version));
  return dek === a.dek || !a.dek ? a : { ...a, dek, kid: secretsKeyId() };
}
export default kind<Row>({
  name: 'browser-profiles', places: ['browser_profiles.state_enc', 'browser_profiles.archives'], scope: 'global', table: t, id: t.id,
  // A state is up to 4 MiB, and more once it is sealed.
  page: 10,
  columns: { org: t.orgId, id: t.id, state: t.stateEnc, archives: t.archives }, sealed: ['state', 'archives'],
  again: (r, again) => ({
    state: again(r.state, profileAad(r.org, r.id)),
    archives: Array.isArray(r.archives) ? r.archives.map((a) => versionAgain(r, a, again)) : again(r.archives as any),
  }),
});
