// A custom domain from nobody's to its owner's and back, with every part it
// crosses but the two outside ones real: the whole API server asked with an API
// key, Caddy as infra/caddy/install-custom-domains.sh sets it up, and its
// certificates over ACME. Stood in for: public DNS (a server of our own, which
// both the API and the CA ask) and the public CA (Pebble, which checks a name
// as the real one does, with port 80 closed as on a control plane). The app
// behind it is the rig's (apps/testRig.ts). Nothing here leaves the machine.
//
// Needs Docker, on Linux for its host network. In CI it fails without; elsewhere it skips.
// Run: DATABASE_URL=<a migrated test database> bun test src/apps/customDomainTls.int.test.ts
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect } from 'node:tls';

process.env.PORT = '0';

import { DB_READY, dbTest, intPg } from '../test/integration';
import { __setDomainsDnsServersForTests } from './domains';
import { dnsServer } from './testDns';
import { Rig } from './testRig';

setDefaultTimeout(120_000);
// Caddy: the version the control planes run.
const CADDY = 'mirror.gcr.io/library/caddy:2.11.4@sha256:0c994536bddb66445885237f1a5dcc1916bccea922661c76b4e9fc24061f9b52';
const PEBBLE = 'ghcr.io/letsencrypt/pebble:2.8.0@sha256:d9080f68f6cb6af8d82134ab26de0aaaf312ac9cba42aecc6d3aede6cb63007b';

/** Not waited for in place: the API it may ask is this process. */
const sh = async (cmd: string[], env: Record<string, string> = {}) => {
  const p = Bun.spawn(cmd, { env: { ...process.env, ...env } as Record<string, string>, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { ok: exit === 0, exit, stdout: out, out: out + err };
};
/** Why the two images are not here, after three tries; null when they are. */
async function missing(): Promise<string | null> {
  if (process.platform !== 'linux') return 'Docker has no host network here';
  if (!Bun.which('docker')) return 'no docker';
  for (const image of [CADDY, PEBBLE]) {
    for (let left = 3; !(await sh(['docker', 'image', 'inspect', image])).ok; left--) {
      if (!left) return `cannot pull ${image}`;
      await sh(['docker', 'pull', '-q', image]);
    }
  }
  return null;
}
const why = DB_READY ? await missing() : null;
if (why && process.env.CI) throw new Error(`custom domains over TLS: ${why}`);
const tlsTest = why ? (name: string, _fn: () => Promise<void>) => test.skip(`SKIP: ${why}: ${name}`, () => {}) : dbTest;

const pg = intPg(4);
const rig = new Rig(pg);
const dir = mkdtempSync(join(tmpdir(), 'custom-domain-tls-'));
const tag = `${process.pid}-${Math.random().toString(36).slice(2, 7)}`;
const containers: string[] = [];
const records: Record<string, string> = {};
const key = `pt_live_cd${tag.replace('-', '')}_${Math.random().toString(36).slice(2)}`;
let dns: Awaited<ReturnType<typeof dnsServer>>;
let server: { port: number; stop(force?: boolean): void };
let https = 0, ca = '';

const freePort = async () => { const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() }); const p = s.port!; await s.stop(true); return p; };
const run = async (name: string, image: string, args: string[], cmd: string[]) => {
  containers.push(`${name}-${tag}`);
  const r = await sh(['docker', 'run', '-d', '--name', `${name}-${tag}`, '--network', 'host', '-v', `${dir}:${dir}:ro`, ...args, image, ...cmd]);
  if (!r.ok) throw new Error(`${name}: ${r.out}`);
};
const logs = async (name: string) => (await sh(['docker', 'logs', `${name}-${tag}`])).out;

beforeAll(async () => {
  if (!DB_READY || why) return;
  await rig.up();
  Object.assign((await import('./worker')).TUNING, { pollMs: 60, drainMs: 0, healthMaxMs: 1500, leaseMs: 3000 });
  dns = await dnsServer(records);
  __setDomainsDnsServersForTests([dns.address]);
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name) VALUES (${`key_${tag}`}, ${rig.org}, ${key.slice(0, key.lastIndexOf('_'))},
           ${new Bun.CryptoHasher('sha256').update(key).digest('hex')}, ${pg.json(['*'])}, 'custom domains over TLS')`;
  server = (await import('../server')).default as unknown as typeof server;

  // The CA: its own HTTPS under a certificate made here, its look at a name through our DNS.
  const made = await sh(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=pebble', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', join(dir, 'ca.key'), '-out', join(dir, 'ca.pem')]);
  if (!made.ok) throw new Error(made.out);
  await sh(['chmod', '-R', 'a+rX', dir]);
  const [acme, manage, http, closed, tls] = [await freePort(), await freePort(), await freePort(), await freePort(), await freePort()];
  https = tls;
  writeFileSync(join(dir, 'pebble.json'), JSON.stringify({ pebble: {
    listenAddress: `127.0.0.1:${acme}`, managementListenAddress: `127.0.0.1:${manage}`,
    certificate: join(dir, 'ca.pem'), privateKey: join(dir, 'ca.key'), httpPort: closed, tlsPort: https, ocspResponderURL: '',
  } }));
  await run('pebble', PEBBLE, ['-e', 'PEBBLE_VA_NOSLEEP=1', '-e', 'PEBBLE_WFE_NONCEREJECT=0'], ['-config', join(dir, 'pebble.json'), '-dnsserver', dns.address]);
  const own = { tls: { ca: readFileSync(join(dir, 'ca.pem'), 'utf8') } } as RequestInit;
  ca = await rig.until('the CA', () => fetch(`https://127.0.0.1:${manage}/roots/0`, own).then((r) => r.ok ? r.text() : null, () => null));
  writeFileSync(join(dir, 'root.pem'), ca);

  // A control plane's front proxy, as it is before custom domains; then what an operator runs.
  writeFileSync(join(dir, 'Caddyfile'), `{
	auto_https disable_redirects
	admin off
	http_port ${http}
	https_port ${https}
	acme_ca https://127.0.0.1:${acme}/dir
	acme_ca_root ${join(dir, 'ca.pem')}
}
api.acme.io {
	tls internal
	reverse_proxy 127.0.0.1:${server.port}
}
`);
  const installed = await sh(['bash', resolve(import.meta.dir, '../../../../infra/caddy/install-custom-domains.sh'), join(dir, 'Caddyfile'), join(dir, 'conf.d')], {
    PT_DOMAIN_NODES: '1', NO_RELOAD: '1', PT_CP_API: `http://127.0.0.1:${server.port}`, CADDY: `docker run --rm -v ${dir}:${dir}:ro ${CADDY} caddy`,
  });
  if (!installed.ok) throw new Error(installed.out);
  await run('caddy', CADDY, [], ['caddy', 'run', '--config', join(dir, 'Caddyfile'), '--adapter', 'caddyfile']);
  await rig.until('Caddy', () => fetch(`https://127.0.0.1:${https}/health`, { headers: { host: 'api.acme.io' }, tls: { serverName: 'api.acme.io', rejectUnauthorized: false } } as RequestInit).then((r) => r.ok, () => null));
}, 120_000);

afterAll(async () => {
  for (const c of containers) await sh(['docker', 'rm', '-f', c]);
  rmSync(dir, { recursive: true, force: true });
  if (DB_READY && !why) {
    __setDomainsDnsServersForTests(null);
    dns?.close();
    server?.stop(true);
    await pg`DELETE FROM api_keys WHERE id = ${`key_${tag}`}`;
    await rig.down();
  }
  await pg.end();
});

/** The API as the domain's owner calls it. */
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${server.port}/v1/apps/${path}`, {
    method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json() as any };
};
/** What a browser that trusts the CA gets at https://<name>/, a connection of its own; 'no TLS' when the handshake fails. */
const visit = async (name: string): Promise<{ status: number; body: string } | 'no TLS'> => {
  const r = await sh(['curl', '-sS', '-m', '40', '--noproxy', '*', '--cacert', join(dir, 'root.pem'), '--resolve', `${name}:${https}:127.0.0.1`, '-w', '\n%{http_code}', `https://${name}:${https}/page`]);
  // 35: refused in the handshake. 60 would be a certificate that is not the name's, or not the CA's.
  if (r.exit === 35) return 'no TLS';
  if (!r.ok) throw new Error(`curl ${name}: exit ${r.exit} ${r.out}`);
  const cut = r.stdout.lastIndexOf('\n');
  return { status: Number(r.stdout.slice(cut + 1)), body: r.stdout.slice(0, cut) };
};
/** A WebSocket to it, by hand: Bun's own sends no other server name than the address it dials. */
async function socket(name: string) {
  const s = connect({ host: '127.0.0.1', port: https, servername: name, ca });
  let got = Buffer.alloc(0) as Buffer, ended = false;
  s.on('data', (b: Buffer) => { got = Buffer.concat([got, b]); }).on('error', () => {}).on('close', () => { ended = true; });
  /** The next `n` bytes. */
  const take = (n: number | string) => rig.until(`${n} from the socket`, async () => {
    const size = typeof n === 'number' ? n : got.indexOf(n) + n.length;
    if (got.length < size || (typeof n === 'string' && !got.includes(n))) { if (ended) throw new Error(`the socket ended after ${JSON.stringify(got.toString('latin1'))}`); return null; }
    const head = got.subarray(0, size);
    got = got.subarray(size);
    return head;
  });
  const frame = async () => { const [op, size] = await take(2); return { op: op! & 15, data: size ? await take(size) : Buffer.alloc(0) }; };
  s.write(`GET /socket HTTP/1.1\r\nHost: ${name}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${btoa('a custom domain!')}\r\n\r\n`);
  expect((await take('\r\n\r\n')).toString()).toStartWith('HTTP/1.1 101 ');
  return {
    /** Sends a text frame (masked with zeros) and answers what comes back. */
    echo: async () => { s.write(Buffer.from([0x81, 0x82, 0, 0, 0, 0, ...Buffer.from('hi')])); return (await frame()).data.toString(); },
    /** The code it is closed with. */
    get closed() { return frame().then((f) => { s.destroy(); return f.op === 8 ? f.data.readUInt16BE(0) : f; }); },
  };
}
const addDomain = async (app: string, hostname: string) => {
  const r = await api('POST', `${app}/domains`, { hostname });
  expect(r.status).toBe(201);
  return r.body;
};
/** What the owner does with the answer: both records, and the address the CNAME leads to, for the CA. */
const publish = (d: any) => {
  const { txt, cname } = d.dns_instructions;
  Object.assign(records, { [`TXT ${txt.host}`]: txt.value, [`CNAME ${cname.host}`]: cname.target, [`A ${cname.host}`]: '127.0.0.1' });
};
const live = async () => {
  const a = await rig.create('web:1', 'one');
  const d = await rig.ended(a.d);
  expect(d.status).toBe('live');
  return { id: a.id, served: { status: 200, body: `sandbox ${d.sandbox_id}` } };
};

tlsTest('a hostname is proved, gets a certificate, serves its app, and is nobody\'s once removed', async () => {
  const app = await live(), name = `shop-${tag}.example.com`;

  // Added: no certificate, and the CA never hears of it.
  const d = await addDomain(app.id, name);
  expect(await visit(name)).toBe('no TLS');
  // Pointed here, not proved: the same.
  publish(d);
  const { txt } = d.dns_instructions;
  delete records[`TXT ${txt.host}`];
  expect(await api('POST', `${app.id}/domains/${d.id}/verify`)).toMatchObject({ status: 422, body: { code: 'txt_missing', status: 'pending' } });
  expect(await visit(name)).toBe('no TLS');
  expect(await logs('pebble')).not.toContain(name);

  // Proved: the first visit gets the certificate, however lately the name was refused.
  records[`TXT ${txt.host}`] = txt.value;
  expect(await api('POST', `${app.id}/domains/${d.id}/verify`)).toMatchObject({ status: 200, body: { status: 'verified' } });
  expect(await visit(name)).toEqual(app.served);
  expect(await logs('pebble')).toContain(name);
  expect(rig.seen.at(-1)).toMatchObject({ path: '/page', forwardedHost: name });
  const ws = await socket(name);
  expect(await ws.echo()).toBe('hi');

  // Removed: the certificate Caddy holds still opens the connection, and there is nothing behind it.
  expect(await api('DELETE', `${app.id}/domains/${d.id}`)).toMatchObject({ status: 200, body: { deleted: true } });
  expect(await visit(name)).toMatchObject({ status: 404, body: expect.stringContaining('no-such-app') });
  expect(await ws.closed).toBe(1008);

  // Its records still stand. Added again it is a new claim, which they do not prove.
  const again = await addDomain(app.id, name);
  expect(again.dns_instructions.txt.value).not.toBe(txt.value);
  expect(await api('POST', `${app.id}/domains/${again.id}/verify`)).toMatchObject({ status: 422, body: { code: 'txt_missing' } });
  expect(await visit(name)).toMatchObject({ status: 404 });
});

tlsTest('a hostname removed before its first visit never gets a certificate; the API\'s own name keeps its site', async () => {
  const app = await live(), name = `gone-${tag}.example.com`;
  const d = await addDomain(app.id, name);
  publish(d);
  expect((await api('POST', `${app.id}/domains/${d.id}/verify`)).body.status).toBe('verified');
  expect((await api('DELETE', `${app.id}/domains/${d.id}`)).status).toBe(200);
  expect(await visit(name)).toBe('no TLS');
  expect(await logs('pebble')).not.toContain(name);
  const own = await fetch(`https://127.0.0.1:${https}/v1/apps`, { headers: { host: 'api.acme.io' }, tls: { serverName: 'api.acme.io', rejectUnauthorized: false } } as RequestInit);
  expect(own.status).toBe(401);
});
