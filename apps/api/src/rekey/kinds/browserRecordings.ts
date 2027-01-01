// The key that a recording is sealed with. The video itself is not touched: only its key is under this one. A recording
// that was deleted has none any more, and gets none here.
import { recordingAad } from '../../browsers/recordingSeal';
import { browserRecordings as t } from '../../browsers/schema';
import type { EncryptedSecretV2 } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ org: string; browser: string; id: string; key?: EncryptedSecretV2 }>({
  name: 'browser-recordings', places: ['browser_recordings.key_enc'], scope: 'regional', table: t, id: t.id,
  columns: { org: t.orgId, browser: t.browserId, id: t.id, key: t.keyEnc }, sealed: ['key'],
  again: (r, again) => ({ key: again(r.key, recordingAad(r.org, r.browser, r.id)) }),
});
