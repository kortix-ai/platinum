// Run by siteServe.int.test.ts in a process of its own: twice as many clients as
// this process streams to at once, of four organizations with two apps each, over
// real connections. They read the head of the answer and then nothing. How many
// are served, how many refused, and what that adds to the process's memory.
import { connect } from 'node:net';
import { suspendServerIdleTimeout } from '../responseStream';
import { ProxyAdmissionRefused, STATIC_STREAM_LIMITS, acquireStaticStream } from '../proxyAdmission';
import { __setSiteStorageForTests } from './siteStore';
import { serveStaticSite } from './siteServe';
import { db } from '../db/client';

if (process.argv[2] === 'clients') {
  const answered: Record<string, number> = {};
  for (let i = 0; i < 2 * STATIC_STREAM_LIMITS.total; i++) {
    const c = connect(Number(process.argv[3]), '127.0.0.1', () => c.write(`GET /v.mp4 HTTP/1.1\r\nHost: x\r\nx-app: ${i % 8}\r\n\r\n`));
    c.once('data', (b) => { const status = b.toString('latin1').slice(9, 12); answered[status] = (answered[status] ?? 0) + 1; c.pause(); });
  }
  await Bun.sleep(5000);
  console.log(JSON.stringify(answered));
  process.exit(0);
}

const MiB = 1024 * 1024, SIZE = 50 * MiB;
__setSiteStorageForTests({
  async read(_key: string, r: { start: number; end: number }) { await Bun.sleep(1); return new Uint8Array(r.end - r.start).fill(7); },
} as any);
(db as any).execute = async () => [{ path: 'v.mp4', sha256: 'v', size_bytes: SIZE, content_type: 'video/mp4' }];
const server = Bun.serve({ port: 0, idleTimeout: 60, async fetch(q, s) {
  const app = Number(q.headers.get('x-app')), orgId = `org_${app % 4}`;
  try {
    return await serveStaticSite(q, { siteId: 'site_x', orgId, spa: false }, true, { signal: q.signal, suspendIdle: () => suspendServerIdleTimeout(s, q), admit: () => acquireStaticStream(`app_${app}`, orgId) });
  } catch (e) { if (e instanceof ProxyAdmissionRefused) return new Response('', { status: 503 }); throw e; }
} });

const rss = () => process.memoryUsage.rss() / MiB;
Bun.gc(true); await Bun.sleep(100);
const base = rss();
let peak = base;
const t = setInterval(() => { peak = Math.max(peak, rss()); }, 10);
// In a process of their own: what they hold is not this one's.
const clients = Bun.spawn(['bun', import.meta.path, 'clients', String(server.port)], { stdout: 'pipe', stderr: 'inherit' });
const answered = JSON.parse((await new Response(clients.stdout).text()).trim().split('\n').at(-1)!);
clearInterval(t);
console.log(JSON.stringify({ asked: 2 * STATIC_STREAM_LIMITS.total, streamed: answered['200'], refused: answered['503'], peakMiB: Math.round(peak - base) }));
process.exit(0);
