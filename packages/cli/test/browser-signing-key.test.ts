// `pt browser signing-key …` and `pt browser create --web-bot-auth[-key]` against a stub API:
// the routes and bodies sent, and that an uploaded private key is sent but never printed.
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const MAIN = join(import.meta.dir, '..', 'src', 'main.ts');
const KID = 'poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U';
const KEY = {
  id: KID, name: 'agent', public_key: { kty: 'OKP', crv: 'Ed25519', x: 'xx', kid: KID }, source: 'uploaded',
  signature_agent: 'https://api.example.test/v1/web-bot-auth/directories/wbd_0123456789abcdef0123456789abcdef',
  directory_url: 'https://api.example.test/v1/web-bot-auth/directories/wbd_0123456789abcdef0123456789abcdef',
  status: 'active', replaces: null, replaced_by: null, retires_at: null, created_at: '2026-12-02T00:00:00Z',
};

let server: ReturnType<typeof Bun.serve>;
let apiUrl = '';
const seen: { method: string; path: string; body: any }[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const p = new URL(req.url).pathname;
      const body = req.method === 'GET' || req.method === 'DELETE' ? undefined : await req.json();
      seen.push({ method: req.method, path: p + new URL(req.url).search, body });
      if (p === '/v1/browsers' && req.method === 'POST') return Response.json({ id: 'brw_1', cdp_url: 'wss://x' }, { status: 201 });
      if (p === '/v1/browsers/signing-keys' && req.method === 'GET') return Response.json({ rows: [KEY], total: 1, has_more: false });
      if (p === '/v1/browsers/signing-keys' || p.endsWith('/rotate')) return Response.json(KEY, { status: 201 });
      if (p === `/v1/browsers/signing-keys/${KID}` && req.method === 'DELETE') return Response.json({ id: KID, deleted: true });
      if (p === `/v1/browsers/signing-keys/${KID}`) return Response.json(KEY);
      return Response.json({ error: 'no route', path: p }, { status: 404 });
    },
  });
  apiUrl = `http://127.0.0.1:${server.port}`;
});
afterAll(() => server?.stop(true));

async function pt(args: string[], output = 'table'): Promise<string> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args, '--api-url', apiUrl], {
    stdin: new TextEncoder().encode(''), stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, PLATINUM_API_KEY: 'pt_live_test', NO_COLOR: '1', PLATINUM_OUTPUT: output },
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`pt exited ${code}: ${err}`);
  return out + err;
}

describe('pt browser signing-key', () => {
  test('create generates by default, and uploads a PEM or JWK file it never prints', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-bsk-'));
    const priv = generateKeyPairSync('ed25519').privateKey;
    const pem = priv.export({ format: 'pem', type: 'pkcs8' }) as string;
    const jwk = priv.export({ format: 'jwk' }) as { d: string };
    writeFileSync(join(dir, 'key.pem'), pem, { mode: 0o600 });
    writeFileSync(join(dir, 'key.jwk'), JSON.stringify(jwk), { mode: 0o600 });
    seen.length = 0;
    const outs = [
      await pt(['browser', 'signing-key', 'create']),
      await pt(['browser', 'signing-key', 'create', '--name', 'agent', '--signature-agent', 'https://bots.example', '--private-key-file', join(dir, 'key.pem')]),
      await pt(['browser', 'signing-key', 'create', '--private-key-file', join(dir, 'key.jwk')], 'json'),
    ];
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(Array(3).fill('POST /v1/browsers/signing-keys'));
    expect(seen[0].body).toEqual({});
    expect(seen[1].body).toEqual({ name: 'agent', signature_agent: 'https://bots.example', private_key: pem.trim() });
    expect(seen[2].body).toEqual({ private_key: jwk });
    for (const out of outs) {
      expect(out).toContain(KID);
      expect(out).not.toContain(jwk.d);
      expect(out).not.toContain(pem.split('\n')[1]);
    }
  });

  test('list, get, rotate and rm hit their routes', async () => {
    seen.length = 0;
    expect(await pt(['browser', 'signing-key', 'list', '--limit', '5'])).toContain(KID);
    await pt(['browser', 'signing-key', 'get', KID]);
    await pt(['browser', 'signing-key', 'rotate', KID, '--overlap', '3600']);
    expect(await pt(['browser', 'signing-key', 'rm', KID])).toContain(`deleted ${KID}`);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      'GET /v1/browsers/signing-keys?limit=5', `GET /v1/browsers/signing-keys/${KID}`,
      `POST /v1/browsers/signing-keys/${KID}/rotate`, `DELETE /v1/browsers/signing-keys/${KID}`,
    ]);
    expect(seen[2].body).toEqual({ overlap_seconds: 3600 });
  });

  test('browser create --web-bot-auth signs under the platform key, --web-bot-auth-key under one of yours', async () => {
    seen.length = 0;
    await pt(['browser', 'create', '--web-bot-auth']);
    await pt(['browser', 'create', '--web-bot-auth-key', KID]);
    expect(seen.map((s) => s.body)).toEqual([{ web_bot_auth: true }, { web_bot_auth: { key_id: KID } }]);
  });
});
