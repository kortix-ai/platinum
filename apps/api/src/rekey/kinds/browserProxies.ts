// The address and login of a proxy that a browser was given. Read again whenever the browser starts.
import { proxyAad } from '../../browsers/proxy';
import { browsers as t } from '../../browsers/schema';
import type { EncryptedSecretV2 } from '../../secrets';
import { kind } from '../rekey';

export default kind<{ org: string; id: string; proxy?: EncryptedSecretV2 }>({
  name: 'browser-proxies', places: ['browsers.proxy_enc'], scope: 'regional', table: t, id: t.id,
  columns: { org: t.orgId, id: t.id, proxy: t.proxyEnc }, sealed: ['proxy'],
  again: (r, again) => ({ proxy: again(r.proxy, proxyAad(r.org, r.id)) }),
});
