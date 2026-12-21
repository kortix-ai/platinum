// Run by siteServe.int.test.ts in a process of its own: 240 requests at once for
// the compressed form of 80 files of 4 MiB, on a store that keeps none of them,
// and what that adds to this process's memory. Those there is no room to
// compress for are sent as they are, to as many clients as have a place; the
// others are told to come back.
import { __setSiteStorageForTests, sitePrefix } from './siteStore';
import { __siteCacheForTests, serveStaticSite } from './siteServe';
import { ProxyAdmissionRefused, acquireStaticStream } from '../proxyAdmission';
import { db } from '../db/client';

const MiB = 1024 * 1024, SIZE = 4 * MiB, FILES = 80;
/** 64 KiB of a file, made as it is read. */
const chunk = (n: number, at: number) => { const b = Buffer.alloc(65536, `${n} ${at} text that compresses, though not to nothing `); for (let i = 0; i < b.length; i += 24) b[i] = 33 + ((i * 7919 + at + n * 31) % 90); return new Uint8Array(b); };
__setSiteStorageForTests({
  async read(key: string, { start, end }: { start: number; end: number }) {
    const n = Number(key.split('/').at(-1)), bytes = new Uint8Array(end - start);
    for (let at = start; at < end; at += 65536) { if (at % MiB === 0) await Bun.sleep(5); bytes.set(chunk(n, at), at - start); }
    return bytes;
  },
} as any);
(db as any).execute = async (q: any) => {
  const path = JSON.stringify(q).match(/"(\d+)\.css"/)?.[1];
  return path === undefined ? [] : [{ path: `${path}.css`, sha256: path, size_bytes: SIZE, content_type: 'text/css' }];
};
void sitePrefix;

const rss = () => process.memoryUsage.rss() / MiB;
Bun.gc(true); await Bun.sleep(100);
const base = rss();
let peak = base, wrong = 0, compressed = 0, plain = 0, refused = 0;
const t = setInterval(() => { peak = Math.max(peak, rss()); }, 5);
const one = async (i: number) => {
  const res = await serveStaticSite(new Request(`http://x/${i % FILES}.css`, { headers: { 'accept-encoding': 'gzip' } }), { siteId: 'site_x', orgId: 'org_x', spa: false }, true, { admit: () => acquireStaticStream('app_x', 'org_x') })
    .catch((e) => { if (e instanceof ProxyAdmissionRefused) return null; throw e; });
  if (!res) { refused++; return; }
  if (res.status !== 200) { wrong++; return; }
  const zip = res.headers.get('content-encoding') === 'gzip';
  let n = 0;
  if (zip) compressed++; else plain++;
  for await (const b of res.body!) n += b.length;
  if (n !== (zip ? Number(res.headers.get('content-length')) : SIZE)) wrong++;
};
await Promise.all(Array.from({ length: 3 * FILES }, (_, i) => one(i)));
clearInterval(t);
console.log(JSON.stringify({ requests: 3 * FILES, wrong, compressed, plain, refused, peakMiB: Math.round(peak - base), cachedMiB: Math.round(__siteCacheForTests.held().bytes / MiB) }));
process.exit(0);
