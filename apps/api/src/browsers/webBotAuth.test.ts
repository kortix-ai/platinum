// Web Bot Auth: the signature and the key directory against the profile deployed
// verifiers check, and the in-guest signer run for real against a stand-in Chromium and
// control plane.

import { afterAll, expect, test } from 'bun:test';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryResponse, jwkThumbprint, parseKeys, signRequest, validAuthority } from './webBotAuth';
import { WBA_SIGNER_SCRIPT } from './webBotAuthGuest';

// The RFC 9421 Appendix B.1.4 Ed25519 test key, and a second.
const TEST_SEED = 'n4Ni-HpISpVObnQMW0wOhCKROaIKqKtW_2ZYb2p9KcU';
const SECOND_SEED = Buffer.alloc(32, 7).toString('base64url');
const prevKeys = process.env.PT_WEB_BOT_AUTH_KEYS, prevAgent = process.env.PT_WEB_BOT_AUTH_AGENT;
process.env.PT_WEB_BOT_AUTH_KEYS = `${TEST_SEED},${SECOND_SEED}`;
process.env.PT_WEB_BOT_AUTH_AGENT = 'https://api.example.test/ignored-path';
afterAll(() => {
  if (prevKeys === undefined) delete process.env.PT_WEB_BOT_AUTH_KEYS; else process.env.PT_WEB_BOT_AUTH_KEYS = prevKeys;
  if (prevAgent === undefined) delete process.env.PT_WEB_BOT_AUTH_AGENT; else process.env.PT_WEB_BOT_AUTH_AGENT = prevAgent;
});

const pub = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
const sfBytes = (v: string) => Buffer.from(/^[^=]+=:(.*):$/.exec(v)![1], 'base64');
const inner = (v: string) => v.slice(v.indexOf('=') + 1);

test('key ids are RFC 7638 thumbprints (the RFC 8037 example and the RFC 9421 test key)', () => {
  expect(jwkThumbprint('11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo')).toBe('kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
  expect(parseKeys(TEST_SEED)[0].kid).toBe('poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U');
  // A bad entry is named by position, never echoed.
  expect(() => parseKeys(`${TEST_SEED},c2hvcnQ`)).toThrow(/entry 2 is not a 32-byte/);
  try { parseKeys('c2hvcnQ'); } catch (e) { expect((e as Error).message).not.toContain('c2hvcnQ'); }
});

test('a request signature covers the authority and Signature-Agent and verifies with the first key only', () => {
  const now = 1_800_000_000;
  const { headers, expires } = signRequest('shop.example.com:8443', now);
  expect(expires).toBe(now + 60);
  expect(headers['Signature-Agent']).toBe('"https://api.example.test"');
  const params = inner(headers['Signature-Input']);
  expect(params).toMatch(/^\("@authority" "signature-agent"\);created=1800000000;keyid="poqkLGiymh_W0uP6PZFw-dvez3QJT5SolqXBCW38r0U";alg="ed25519";expires=1800000060;nonce="[A-Za-z0-9+/]{86}==";tag="web-bot-auth"$/);
  const base = (authority: string) => Buffer.from(`"@authority": ${authority}\n"signature-agent": ${headers['Signature-Agent']}\n"@signature-params": ${params}`);
  const [first, second] = parseKeys(process.env.PT_WEB_BOT_AUTH_KEYS);
  expect(verify(null, base('shop.example.com:8443'), pub(first.x), sfBytes(headers.Signature))).toBe(true);
  expect(verify(null, base('other.example.com'), pub(first.x), sfBytes(headers.Signature))).toBe(false);
  expect(verify(null, base('shop.example.com:8443'), pub(second.x), sfBytes(headers.Signature))).toBe(false);
});

test('the directory lists every public key and proves each over its own authority and digest', () => {
  const now = 1_800_000_000;
  const { body, headers } = directoryResponse('api.example.test', now);
  expect(headers['content-type']).toBe('application/http-message-signatures-directory+json');
  expect(headers['content-digest']).toBe(`sha-256=:${createHash('sha256').update(body).digest('base64')}:`);
  const { keys } = JSON.parse(body);
  expect(keys).toHaveLength(2);
  for (const k of keys) {
    expect(Object.keys(k).sort()).toEqual(['crv', 'kid', 'kty', 'x']);
    expect(k.kid).toBe(jwkThumbprint(k.x));
  }
  const inputs = headers['signature-input'].split(', '), sigs = headers.signature.split(', ');
  keys.forEach((k: any, i: number) => {
    const params = inner(inputs[i]);
    expect(params).toBe(`("@authority";req "content-digest");created=${now};expires=${now + 300};keyid="${k.kid}";alg="ed25519";tag="http-message-signatures-directory"`);
    const base = `"@authority";req: api.example.test\n"content-digest": ${headers['content-digest']}\n"@signature-params": ${params}`;
    expect(verify(null, Buffer.from(base), pub(k.x), sfBytes(sigs[i]))).toBe(true);
  });
});

test('only a lowercase host[:port] is signed', () => {
  for (const a of ['example.com', 'a-b.example.co.uk:8443', '127.0.0.1:3000', '[::1]:8080', 'xn--bcher-kva.example']) expect(validAuthority(a)).toBe(true);
  for (const a of ['Example.com', 'example.com/', 'a b', 'example.com:abc', '', 'ex"ample.com', 'example.com\n', 7]) expect(validAuthority(a)).toBe(false);
});

// The signer against a stand-in DevTools server and sign endpoint: it turns interception on,
// says it is ready, signs with what the control plane answered (asked once per authority),
// keeps the request's own headers, leaves a request that carries a signature alone, and sends
// a request on unsigned when the control plane does not answer.
test('the guest signer signs every paused request and never holds one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wba-guest-'));
  const asked: string[] = [];
  const signer = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    if (req.headers.get('authorization') !== 'Bearer tok') return new Response('no', { status: 401 });
    const { authority } = await req.json() as { authority: string };
    asked.push(authority);
    if (authority === 'down.example') return new Response('', { status: 503 });
    return Response.json(signRequest(authority));
  } });
  const continued: any[] = [];
  let enabled: any = null;
  const devtools = Bun.serve({ port: 0, hostname: '127.0.0.1',
    fetch(req, srv) {
      if (new URL(req.url).pathname === '/json/version') return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${srv.port}/devtools/browser/x` });
      return srv.upgrade(req) ? undefined : new Response('', { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const m = JSON.parse(String(raw));
        if (m.method === 'Fetch.enable') {
          enabled = m.params; ws.send(JSON.stringify({ id: m.id, result: {} }));
          const pause = (requestId: string, url: string, headers: Record<string, string>) =>
            ws.send(JSON.stringify({ method: 'Fetch.requestPaused', params: { requestId, request: { url, method: 'GET', headers } } }));
          pause('1', 'https://shop.example.com/a', { 'User-Agent': 'UA', Cookie: 'c=1', Referer: 'https://shop.example.com/full/path' });
          pause('2', 'https://shop.example.com/b', { 'User-Agent': 'UA' });
          pause('3', 'https://own.example/', { Signature: 'sig1=:x:', 'Signature-Input': 'sig1=()' });
          pause('4', 'https://down.example/', {});
          pause('5', 'data:text/plain,hi', {});
        } else if (m.method === 'Fetch.continueRequest') continued.push(m.params);
      },
    },
  });
  writeFileSync(join(dir, 'cfg.json'), JSON.stringify({ endpoint: `http://127.0.0.1:${signer.port}/sign`, token: 'tok' }));
  writeFileSync(join(dir, 'signer.js'), WBA_SIGNER_SCRIPT);
  const proc = Bun.spawn(['node', join(dir, 'signer.js'), join(dir, 'cfg.json'), join(dir, 'ready'), `127.0.0.1:${devtools.port}`], { stderr: 'pipe' });
  try {
    for (let i = 0; i < 100 && continued.length < 5; i++) await Bun.sleep(50);
    expect(enabled).toEqual({ patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    expect(existsSync(join(dir, 'ready'))).toBe(true);
    const byId = Object.fromEntries(continued.map((p) => [p.requestId, p]));
    expect(Object.keys(byId).sort()).toEqual(['1', '2', '3', '4', '5']);
    const h1 = Object.fromEntries(byId['1'].headers.map((h: any) => [h.name, h.value]));
    expect(h1['User-Agent']).toBe('UA');
    // Chromium adds these itself after interception; given back, a Referer escapes the referrer policy on a redirect.
    expect(h1.Cookie).toBeUndefined();
    expect(h1.Referer).toBeUndefined();
    expect(h1['Signature-Agent']).toBe('"https://api.example.test"');
    expect(inner(h1['Signature-Input'])).toMatch(/^\("@authority" "signature-agent"\);/);
    expect(byId['2'].headers.find((h: any) => h.name === 'Signature').value).toBe(h1.Signature);
    for (const id of ['3', '4', '5']) expect(byId[id].headers).toBeUndefined();
    expect(asked.sort()).toEqual(['down.example', 'shop.example.com']);
  } finally {
    proc.kill(); signer.stop(true); devtools.stop(true);
  }
});
