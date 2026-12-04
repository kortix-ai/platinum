// The New browser panel's Connect column (app/dashboard/browser-connect.ts): the code for every language and
// client, for every kind of body the form builds. The code must parse, carry exactly the body the panel would
// post, connect with the chosen client, print the browser's id and live view URL but never its CDP URL, always
// delete the browser, and never hold a secret: the API key and a proxy password are read from the environment,
// and a proxy password that is not set stops the code before it starts a browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { PASSWORD_ENV, buildCreateBody, type CreateBody, type CreateForm } from '../app/dashboard/browser-create';
import {
  BROWSER_USE_MODEL, CLIENTS, DEFAULT_API, KEY_ENV, LANGS, PUBLISHED, agentPrompt, clientIn, snippet, unavailable, type Client, type Lang,
} from '../app/dashboard/browser-connect';

const SECRET = 's3cr3t-"quote\'-\\back';
const body = (form: Partial<CreateForm>): CreateBody => {
  const out = buildCreateBody(form);
  assert.equal(out.error, undefined, `unexpected refusal: ${out.error}`);
  return out.body!;
};

// Every kind of body: the default, each option family, and everything at once with a password that has every
// character a careless escape would break on.
const BODIES: Record<string, CreateBody> = {
  default: body({}),
  empty: {},
  managed: body({ network: 'managed', managedCountry: 'US', timeout: '30' }),
  custom: body({ network: 'custom', proxyServer: 'socks5://proxy.example.com:1080', proxyUsername: 'me', proxyPassword: SECRET, proxyCountry: 'DE' }),
  customNoPassword: body({ network: 'custom', proxyServer: 'http://proxy.example.com:8080' }),
  everything: body({
    name: "bob's \"browser\"", profileId: 'bpf_01', display: 'headful', network: 'custom', proxyServer: 'socks5://p.example:1080',
    proxyUsername: 'u', proxyPassword: SECRET, identity: 'custom', fpCountry: 'DE', fpTimezone: 'Europe/Berlin', fpLocale: 'de-DE', fpPlatform: 'mac',
    idle: '15', timeout: 'custom', timeoutCustom: '90', onExpire: 'delete', cdpRestricted: true, webBotAuth: true,
    metadata: [{ key: 'user.id', value: 'u_1 "two"' }, { key: 'tier', value: 'pro' }, { key: '__proto__', value: 'x' }],
  }),
  fingerprintOff: body({ identity: 'off', timeout: '5' }),
};

const combos = (): [Lang, Client][] => LANGS.flatMap((l) => CLIENTS.map((c) => [l, c] as [Lang, Client]));

test('every language and client gives code that holds no secret and reads the key from PLATINUM_API_KEY', () => {
  for (const [name, b] of Object.entries(BODIES)) {
    for (const [lang, client] of combos()) {
      const s = snippet({ lang, client, body: b });
      const where = `${lang}/${client}/${name}`;
      assert.ok(!s.code.includes(SECRET) && !s.install.includes(SECRET), `${where}: the proxy password is not in the code`);
      assert.ok(!/s3cr3t/.test(s.code), `${where}: no part of the password either`);
      assert.ok(!/pt_(live|test)_/.test(s.code), `${where}: no API key`);
      assert.equal(s.env[0], KEY_ENV);
      const keyRead = { python: `os.environ["${KEY_ENV}"]`, javascript: `process.env.${KEY_ENV}`, curl: `$${KEY_ENV}` }[lang];
      assert.ok(s.code.includes(keyRead), `${where}: reads ${KEY_ENV}`);
      const hasPassword = b.proxy?.type === 'custom' && b.proxy.password !== undefined;
      assert.equal(s.env.includes(PASSWORD_ENV), hasPassword, `${where}: names ${PASSWORD_ENV} exactly when there is a password`);
      if (hasPassword) assert.ok(s.code.includes(PASSWORD_ENV), `${where}: reads the password from ${PASSWORD_ENV}`);
    }
  }
});

test('the code prints the browser id and the live view URL, never the CDP URL, and always deletes the browser at the end', () => {
  // Anything that writes to the terminal: Python's print, console.*, echo, printf, and a jq whose output is not captured.
  const PRINTS = /\bprint\(|console\.\w+\(|\becho\b|\bprintf\b|^\s*jq\b|\|\s*jq\b/;
  for (const [name, b] of Object.entries(BODIES)) {
    for (const [lang, client] of combos()) {
      const { code } = snippet({ lang, client, body: b });
      const leaks = code.split('\n').filter((l) => PRINTS.test(l) && /cdp_url/.test(l));
      assert.deepEqual(leaks, [], `${lang}/${client}/${name}: no line prints the CDP URL`);
    }
  }
  for (const [lang, client] of combos()) {
    const { code } = snippet({ lang, client, body: BODIES.default });
    const where = `${lang}/${client}`;
    assert.match(code, { python: /\n {4}print\("browser:", browser\["id"\]\)\n/, javascript: /\n {2}console\.log\("browser:", browser\.id\);\n/, curl: /\necho "browser: \$id"\n/ }[lang], where);
    assert.match(code, /live_url/, where);
    assert.match(code, /\/v1\/browsers\/[^\s]*live-url/, `${where}: mints a live view link`);
    assert.match(code, /"mode": ?"view"|mode: "view"/, `${where}: a view link, not control`);
    if (lang === 'python') {
      assert.match(code, /\ntry:\n[\s\S]*\nfinally:\n {4}pt\.browsers\.delete\(browser\["id"\]\)\n$/, where);
    } else if (lang === 'javascript') {
      assert.match(code, /\ntry \{\n[\s\S]*\n\} finally \{\n {2}await pt\.browsers\.delete\(browser\.id\);\n\}\n$/, where);
    } else {
      assert.match(code, /\nAUTH="Authorization: Bearer \$PLATINUM_API_KEY"\n/, where);
      assert.match(code, /\ntrap 'curl -sS -X DELETE "\$API\/v1\/browsers\/\$id" -H "\$AUTH" >\/dev\/null' EXIT\n/, where);
      assert.match(code, /^#!\/usr\/bin\/env bash\nset -euo pipefail\n/);
    }
  }
});

test('each client connects its own way, and a client a language does not have falls back to Playwright', () => {
  const code = (lang: Lang, client: Client) => snippet({ lang, client, body: BODIES.default }).code;
  assert.match(code('python', 'playwright'), /from playwright\.sync_api import sync_playwright[\s\S]*p\.chromium\.connect_over_cdp\(browser\["cdp_url"\]\)/);
  assert.match(code('python', 'cdp'), /from websockets\.sync\.client import connect[\s\S]*Target\.createTarget/);
  assert.match(code('python', 'browser-use'), new RegExp(`from browser_use import Agent, Browser[\\s\\S]*llm="${BROWSER_USE_MODEL}"[\\s\\S]*Browser\\(cdp_url=browser\\["cdp_url"\\]\\)`));
  assert.match(code('javascript', 'playwright'), /import \{ chromium \} from "playwright";[\s\S]*chromium\.connectOverCDP\(browser\.cdp_url\)/);
  assert.match(code('javascript', 'puppeteer'), /import puppeteer from "puppeteer-core";[\s\S]*puppeteer\.connect\(\{\n {4}browserWSEndpoint: browser\.cdp_url,/);
  assert.match(code('javascript', 'cdp'), /new WebSocket\(browser\.cdp_url\)[\s\S]*Target\.createTarget/);
  assert.ok(unavailable('python', 'puppeteer'));
  assert.ok(unavailable('javascript', 'browser-use'));
  for (const [lang, client] of combos()) {
    if ((lang === 'python' && client === 'puppeteer') || (lang === 'javascript' && client === 'browser-use')) {
      assert.equal(clientIn(lang, client), 'playwright');
      assert.equal(snippet({ lang, client, body: {} }).code, snippet({ lang, client: 'playwright', body: {} }).code);
    } else {
      assert.equal(unavailable(lang, client), null, `${lang}/${client} has code`);
      assert.equal(clientIn(lang, client), client);
    }
  }
  // cURL connects no client (it keeps the CDP URL for one): one script for any client.
  const curls = new Set(CLIENTS.map((c) => snippet({ lang: 'curl', client: c, body: BODIES.managed }).code));
  assert.equal(curls.size, 1);
});

test('the install line names the SDK and the client, and the code says why it posts through request()', () => {
  const install = (lang: Lang, client: Client) => snippet({ lang, client, body: {} }).install;
  assert.equal(install('python', 'playwright'), 'pip install platinum-sdk playwright');
  assert.equal(install('python', 'cdp'), 'pip install platinum-sdk websockets');
  assert.equal(install('python', 'browser-use'), 'pip install platinum-sdk browser-use');
  assert.equal(install('javascript', 'playwright'), 'npm install @platinum-dev/sdk playwright');
  assert.equal(install('javascript', 'puppeteer'), 'npm install @platinum-dev/sdk puppeteer-core');
  assert.equal(install('javascript', 'cdp'), 'npm install @platinum-dev/sdk');
  assert.match(install('curl', 'cdp'), /jq/);
  assert.deepEqual(snippet({ lang: 'python', client: 'browser-use', body: {} }).env, [KEY_ENV, 'ANTHROPIC_API_KEY']);
  assert.ok(snippet({ lang: 'python', client: 'playwright', body: {} }).code.includes(`# ${PUBLISHED.python}'s browsers.create() drops most options,`));
  assert.ok(snippet({ lang: 'javascript', client: 'playwright', body: {} }).code.includes(`// ${PUBLISHED.javascript}'s browsers.create() drops most options,`));
});

test('lines stay short enough to read in the panel, the body one field per line', () => {
  // Every body the panel builds (it always sets the timeout, so never {}).
  for (const [name, b] of Object.entries(BODIES).filter(([n]) => n !== 'empty')) {
    for (const [lang, client] of combos()) {
      const { code } = snippet({ lang, client, body: b, apiUrl: 'https://api-dev.platinum.dev' });
      // A field whose own value is longer than a line (a long name, a long proxy URL) is the only exception.
      const long = code.split('\n').filter((l) => l.length > 80 && !/^\s+("?[\w.]+"?|\[?"[^"]+"\]?): ".{40,}",?$/.test(l));
      assert.deepEqual(long, [], `${lang}/${client}/${name}`);
    }
  }
  const { code } = snippet({ lang: 'python', client: 'playwright', body: BODIES.managed });
  assert.match(code, /json=\{\n {4}"proxy": \{"type": "managed", "country": "US"\},\n {4}"max_duration_minutes": 30,\n\}, timeout=300\)/);
});

test('the API origin is written into the code only when it is not the default one', () => {
  for (const lang of LANGS) {
    const def = snippet({ lang, client: 'playwright', body: {}, apiUrl: DEFAULT_API }).code;
    const none = snippet({ lang, client: 'playwright', body: {} }).code;
    const dev = snippet({ lang, client: 'playwright', body: {}, apiUrl: 'https://api-dev.platinum.dev/' }).code;
    assert.equal(def, none, `${lang}: the default origin is the SDK's own`);
    assert.ok(dev.includes('https://api-dev.platinum.dev') && !dev.includes('https://api-dev.platinum.dev/"'), `${lang}: the dev origin, without a trailing slash`);
  }
  assert.match(snippet({ lang: 'python', client: 'cdp', body: {}, apiUrl: 'https://api-dev.platinum.dev' }).code,
    /\npt = Platinum\(\n {4}token=os\.environ\["PLATINUM_API_KEY"\],\n {4}api_url="https:\/\/api-dev\.platinum\.dev",\n\)\n/);
  assert.match(snippet({ lang: 'javascript', client: 'cdp', body: {}, apiUrl: 'https://api-dev.platinum.dev' }).code,
    /\nconst pt = new Platinum\(\{\n {2}token: process\.env\.PLATINUM_API_KEY,\n {2}apiUrl: "https:\/\/api-dev\.platinum\.dev",\n\}\);\n/);
  assert.match(snippet({ lang: 'python', client: 'cdp', body: {} }).code, /\npt = Platinum\(token=os\.environ\["PLATINUM_API_KEY"\]\)\n/);
  assert.match(snippet({ lang: 'curl', client: 'cdp', body: {} }).code, /\nAPI=https:\/\/api\.platinum\.dev\n/);
});

// ── the body in the code is the body the panel posts ──

/** The body written in JavaScript code, evaluated with the password in the environment. */
function jsBody(code: string): unknown {
  const m = /pt\.request\("POST", "\/v1\/browsers", ([\s\S]*?), \{ timeoutMs: /.exec(code)!;
  return new Function('process', `return (${m[1]});`)({ env: { [PASSWORD_ENV]: SECRET } });
}
/** The body as the panel posts it, the password included. */
const posted = (b: CreateBody) => JSON.parse(JSON.stringify(b));

test('JavaScript: the code parses as a module and carries exactly the body', () => {
  for (const [name, b] of Object.entries(BODIES)) {
    for (const client of CLIENTS) {
      const { code } = snippet({ lang: 'javascript', client, body: b });
      const out = ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, allowJs: true } });
      assert.deepEqual(out.diagnostics?.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')), [], `javascript/${client}/${name} parses`);
      assert.deepEqual(jsBody(code), posted(b), `javascript/${client}/${name}`);
    }
  }
});

const python = spawnSync('python3', ['-c', 'pass']);
test('Python: the code parses and carries exactly the body', { skip: python.error ? 'python3 is not on PATH' : false }, () => {
  // The dict literal, with the password read replaced by the value it reads, through ast.literal_eval.
  const reader = 'import ast, json, sys\nsrc = sys.stdin.read()\nast.parse(src)\n'
    + 'm = src.split("json=", 1)[1].rsplit(", timeout=", 1)[0]\n'
    + `m = m.replace('os.environ["${PASSWORD_ENV}"]', repr(${JSON.stringify(SECRET)}))\n`
    + 'print(json.dumps(ast.literal_eval(m)))';
  for (const [name, b] of Object.entries(BODIES)) {
    for (const client of CLIENTS) {
      const { code } = snippet({ lang: 'python', client, body: b });
      const r = spawnSync('python3', ['-I', '-c', reader], { input: code, encoding: 'utf8' });
      assert.equal(r.status, 0, `python/${client}/${name}: ${r.stderr}`);
      assert.deepEqual(JSON.parse(r.stdout), posted(b), `python/${client}/${name}`);
    }
  }
});

test('cURL: the body goes through the shell intact, and a password through jq as a JSON string', () => {
  for (const [name, b] of Object.entries(BODIES)) {
    const { code } = snippet({ lang: 'curl', client: 'cdp', body: b });
    const hasPassword = b.proxy?.type === 'custom' && b.proxy.password !== undefined;
    const prog = /\nbody=\$\(jq -nc --arg password "\$PROXY_PASSWORD" ('(?:[^']|'\\'')*')\)\n/.exec(code);
    const data = /\n {2}-d ('(?:[^']|'\\'')*')\)\n/.exec(code);
    const sh = (arg: string) => spawnSync('sh', ['-c', `printf '%s' ${arg}`], { encoding: 'utf8' });
    if (hasPassword) {
      assert.ok(prog && !data, `${name}: a jq program builds the body`);
      assert.match(code, /\n {2}-d "\$body"\)\n/);
      const r = sh(prog![1]);
      assert.equal(r.status, 0, r.stderr);
      // The program is the body's JSON with $password where the password goes: as jq would build it.
      assert.deepEqual(JSON.parse(r.stdout.replace('$password', JSON.stringify(SECRET))), posted(b));
    } else {
      assert.ok(data && !prog, `${name}: the body is one quoted argument`);
      const r = sh(data![1]);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), posted(b), name);
    }
    const bashOk = spawnSync('bash', ['-n'], { input: code, encoding: 'utf8' });
    assert.equal(bashOk.status, 0, `${name}: bash -n: ${bashOk.stderr}`);
  }
});

// ── the code, run: every client against stand-ins for the SDK, the API and the client library ──

const CDP_URL = 'wss://cdp.example.test/devtools/browser/never-print-me';
const LIVE_URL = 'https://live.example.test/view/brw_test';
const BROWSER_ID = 'brw_test';

type Run = { calls: string[]; out: string; error?: unknown };

/** JavaScript code run as a module body, its imports replaced by stand-ins that record what the code asks. */
async function runJs(code: string, env: Record<string, string>): Promise<Run> {
  const calls: string[] = [];
  const out: string[] = [];
  const cdp = (url: unknown) => { calls.push(`connect ${url === CDP_URL ? 'cdp_url' : String(url)}`); };
  class Platinum {
    browsers = { delete: async (id: string) => { calls.push(`DELETE /v1/browsers/${id}`); } };
    async request(method: string, path: string) {
      calls.push(`${method} ${path}`);
      return path === '/v1/browsers' ? { id: BROWSER_ID, cdp_url: CDP_URL } : { url: LIVE_URL };
    }
  }
  const page = { goto: async () => {}, title: async () => 'Example Domain' };
  const chromium = { connectOverCDP: async (url: string) => { cdp(url); return { contexts: () => [{ pages: () => [page], newPage: async () => page }], close: async () => {} }; } };
  const puppeteer = { connect: async (o: { browserWSEndpoint: string }) => { cdp(o.browserWSEndpoint); return { pages: async () => [page], newPage: async () => page, disconnect: async () => {} }; } };
  class FakeSocket {
    onopen: (() => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    constructor(url: string) { cdp(url); setTimeout(() => this.onopen?.(), 0); }
    send(data: string) {
      const { id } = JSON.parse(data);
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id, result: { targetId: 'T1' } }) }), 0);
    }
    close() {}
  }
  const log = { log: (...a: unknown[]) => { out.push(a.map(String).join(' ')); } };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<void>;
  const body = code.replace(/^import .*;$/gm, '');
  try {
    await new AsyncFunction('process', 'console', 'Platinum', 'chromium', 'puppeteer', 'WebSocket', body)({ env }, log, Platinum, chromium, puppeteer, FakeSocket);
    return { calls, out: out.join('\n') };
  } catch (error) {
    return { calls, out: out.join('\n'), error };
  }
}

// Python stand-ins: the SDK, Playwright, websockets and browser-use, each recording what the code asks.
const PY_STUBS: Record<string, string> = {
  'record.py': 'import os\ndef call(line):\n    with open(os.environ["CALLS_FILE"], "a") as f:\n        f.write(line + "\\n")\n'
    + 'def cdp(url):\n    call("connect " + ("cdp_url" if url == os.environ["CDP_URL"] else url))\n',
  'platinum.py': 'import os\nfrom record import call\n'
    + 'class _Browsers:\n    def delete(self, id):\n        call("DELETE /v1/browsers/" + id)\n'
    + 'class Platinum:\n    def __init__(self, token=None, api_url=None):\n        self.browsers = _Browsers()\n'
    + '    def request(self, method, path, json=None, timeout=None):\n        call(method + " " + path)\n'
    + `        return {"id": "${BROWSER_ID}", "cdp_url": os.environ["CDP_URL"]} if path == "/v1/browsers" else {"url": "${LIVE_URL}"}\n`,
  'playwright/__init__.py': '',
  'playwright/sync_api.py': 'from record import cdp\n'
    + 'class _Page:\n    def goto(self, url):\n        pass\n    def title(self):\n        return "Example Domain"\n'
    + 'class _Context:\n    pages = [_Page()]\n    def new_page(self):\n        return _Page()\n'
    + 'class _Chrome:\n    contexts = [_Context()]\n'
    + 'class _Chromium:\n    def connect_over_cdp(self, url):\n        cdp(url)\n        return _Chrome()\n'
    + 'class _P:\n    chromium = _Chromium()\n'
    + 'class sync_playwright:\n    def __enter__(self):\n        return _P()\n    def __exit__(self, *a):\n        return False\n',
  'websockets/__init__.py': '',
  'websockets/sync/__init__.py': '',
  'websockets/sync/client.py': 'import json\nfrom record import cdp\n'
    + 'class _Socket:\n    def __init__(self):\n        self.replies = []\n    def __enter__(self):\n        return self\n    def __exit__(self, *a):\n        return False\n'
    + '    def send(self, data):\n        self.replies.append(json.dumps({"id": json.loads(data)["id"], "result": {"targetId": "T1"}}))\n'
    + '    def recv(self):\n        return self.replies.pop(0)\n'
    + 'def connect(url, max_size=None):\n    cdp(url)\n    return _Socket()\n',
  'browser_use.py': 'from record import cdp\n'
    + 'class _Result:\n    def final_result(self):\n        return "Example Domain"\n'
    + 'class Browser:\n    def __init__(self, cdp_url=None):\n        cdp(cdp_url)\n'
    + 'class Agent:\n    def __init__(self, task, llm=None, browser=None):\n        pass\n    async def run(self):\n        return _Result()\n',
};

/** A fresh directory for one run, removed by the caller. */
const scratch = () => mkdtempSync(join(tmpdir(), 'browser-connect-'));
const readCalls = (file: string) => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; } };

function runPy(code: string, env: Record<string, string>): Run & { status: number | null; stderr: string } {
  const dir = scratch();
  try {
    for (const [rel, src] of Object.entries(PY_STUBS)) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), src);
    }
    const calls = join(dir, 'calls.txt');
    const runner = 'import sys\nsys.path.insert(0, sys.argv[1])\nexec(compile(sys.stdin.read(), "browser.py", "exec"), {"__name__": "__main__"})';
    const r = spawnSync('python3', ['-I', '-c', runner, dir], { input: code, encoding: 'utf8', env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', CALLS_FILE: calls, CDP_URL, ...env } });
    return { calls: readCalls(calls), out: r.stdout + r.stderr, status: r.status, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A curl stand-in that answers as the API does and records each call: the method and the path.
const FAKE_CURL = [
  '#!/usr/bin/env bash',
  'method=GET; url=',
  'while [ $# -gt 0 ]; do',
  '  case "$1" in -X) method=$2; shift 2;; http*) url=$1; shift;; *) shift;; esac',
  'done',
  'path=${url#*://*/}',
  'echo "$method /$path" >>"$CALLS_FILE"',
  'case "$method /$path" in',
  `  "POST /v1/browsers") printf '{"id":"${BROWSER_ID}","cdp_url":"%s"}' "$CDP_URL";;`,
  `  "POST /v1/browsers/${BROWSER_ID}/live-url") printf '{"url":"${LIVE_URL}"}';;`,
  'esac',
  '',
].join('\n');

function runCurl(code: string, env: Record<string, string>): Run & { status: number | null; stderr: string } {
  const dir = scratch();
  try {
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'curl'), FAKE_CURL, { mode: 0o755 });
    writeFileSync(join(dir, 'browser.sh'), code);
    const calls = join(dir, 'calls.txt');
    const r = spawnSync('bash', [join(dir, 'browser.sh')], {
      input: '\n', encoding: 'utf8', env: { NODE_ENV: 'test', PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`, CALLS_FILE: calls, CDP_URL, ...env },
    });
    return { calls: readCalls(calls), out: r.stdout + r.stderr, status: r.status, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KEY = { [KEY_ENV]: 'key-for-this-test' };
const WITH_PASSWORD = { ...KEY, [PASSWORD_ENV]: SECRET };

test('JavaScript, run: each client gets the CDP URL, the output shows the id and the live view URL but never the CDP URL, and the browser is deleted', async () => {
  for (const client of ['cdp', 'playwright', 'puppeteer'] as const) {
    for (const name of ['default', 'custom'] as const) {
      const r = await runJs(snippet({ lang: 'javascript', client, body: BODIES[name] }).code, WITH_PASSWORD);
      const where = `javascript/${client}/${name}`;
      assert.equal(r.error, undefined, `${where}: ${r.error}`);
      assert.deepEqual(r.calls, ['POST /v1/browsers', `POST /v1/browsers/${BROWSER_ID}/live-url`, 'connect cdp_url', `DELETE /v1/browsers/${BROWSER_ID}`], where);
      assert.ok(r.out.includes(`browser: ${BROWSER_ID}`) && r.out.includes(`live_url: ${LIVE_URL}`), `${where}: ${r.out}`);
      assert.ok(!r.out.includes(CDP_URL), `${where}: the CDP URL is not printed`);
    }
  }
});

test('JavaScript, run: an unset PROXY_PASSWORD stops the code with a clear error before it starts a browser', async () => {
  const { code } = snippet({ lang: 'javascript', client: 'playwright', body: BODIES.custom });
  for (const env of [KEY, { ...KEY, [PASSWORD_ENV]: '' }]) {
    const r = await runJs(code, env);
    assert.ok(r.error instanceof Error, 'it throws');
    assert.equal((r.error as Error).message, `Set ${PASSWORD_ENV} to the proxy password.`);
    assert.deepEqual(r.calls, [], 'no request: no browser starts with a proxy that cannot authenticate');
  }
  // Without a proxy password there is nothing to check.
  for (const name of ['default', 'managed', 'customNoPassword'] as const) {
    const c = snippet({ lang: 'javascript', client: 'playwright', body: BODIES[name] }).code;
    assert.ok(!c.includes(PASSWORD_ENV), name);
    assert.equal((await runJs(c, KEY)).error, undefined, name);
  }
});

test('Python, run: each client gets the CDP URL, only the id and the live view URL are printed, and a missing PROXY_PASSWORD stops it first', { skip: python.error ? 'python3 is not on PATH' : false }, () => {
  for (const client of ['cdp', 'playwright', 'browser-use'] as const) {
    for (const name of ['default', 'custom'] as const) {
      const r = runPy(snippet({ lang: 'python', client, body: BODIES[name] }).code, WITH_PASSWORD);
      const where = `python/${client}/${name}`;
      assert.equal(r.status, 0, `${where}: ${r.stderr}`);
      assert.deepEqual(r.calls, ['POST /v1/browsers', `POST /v1/browsers/${BROWSER_ID}/live-url`, 'connect cdp_url', `DELETE /v1/browsers/${BROWSER_ID}`], where);
      assert.ok(r.out.includes(`browser: ${BROWSER_ID}`) && r.out.includes(`live_url: ${LIVE_URL}`), `${where}: ${r.out}`);
      assert.ok(!r.out.includes(CDP_URL), `${where}: the CDP URL is not printed`);
    }
  }
  const r = runPy(snippet({ lang: 'python', client: 'playwright', body: BODIES.custom }).code, KEY);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /KeyError: 'PROXY_PASSWORD'/);
  assert.deepEqual(r.calls, []);
});

const jq = spawnSync('jq', ['--version']);
test('cURL, run: the script prints the id and the live view URL, never the CDP URL, deletes the browser, and a missing PROXY_PASSWORD stops it first', { skip: jq.error ? 'jq is not on PATH' : false }, () => {
  for (const name of ['default', 'custom'] as const) {
    const r = runCurl(snippet({ lang: 'curl', client: 'cdp', body: BODIES[name] }).code, WITH_PASSWORD);
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.deepEqual(r.calls, ['POST /v1/browsers', `POST /v1/browsers/${BROWSER_ID}/live-url`, `DELETE /v1/browsers/${BROWSER_ID}`], name);
    assert.ok(r.out.includes(`browser: ${BROWSER_ID}`) && r.out.includes(`live_url: ${LIVE_URL}`), `${name}: ${r.out}`);
    assert.ok(!r.out.includes(CDP_URL), `${name}: the CDP URL is not printed`);
  }
  const r = runCurl(snippet({ lang: 'curl', client: 'cdp', body: BODIES.custom }).code, KEY);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /PROXY_PASSWORD: unbound variable/);
  assert.deepEqual(r.calls, []);
});

test('Copy for agents: a short brief with the rules, the MCP server, the docs and the code, and no secret', () => {
  const s = snippet({ lang: 'python', client: 'playwright', body: BODIES.custom });
  const p = agentPrompt({ snippet: s, minutes: 15, onExpire: 'pause', restricted: false, docsUrl: 'https://www.platinum.dev/docs/browsers', mcpUrl: 'https://api.platinum.dev/mcp' });
  assert.ok(!p.includes(SECRET));
  assert.match(p, /The API key is in PLATINUM_API_KEY\. Never print it/);
  assert.match(p, /prints its id and a live view URL/);
  assert.doesNotMatch(p.split('```')[0], /prints its CDP URL/);
  assert.match(p, /The proxy password is in PROXY_PASSWORD/);
  assert.match(p, /cookies included/);
  assert.match(p, /paused after 15 min/);
  assert.match(p, /MCP server at https:\/\/api\.platinum\.dev\/mcp \(header "Authorization: Bearer \$PLATINUM_API_KEY"\)/);
  assert.match(p, /Docs: https:\/\/www\.platinum\.dev\/docs\/browsers/);
  assert.match(p, /Install: pip install platinum-sdk playwright/);
  assert.ok(p.includes('```python\n' + s.code.trimEnd() + '\n```'));
  const r = agentPrompt({ snippet: snippet({ lang: 'javascript', client: 'cdp', body: BODIES.default }), minutes: 90, onExpire: 'delete', restricted: true, docsUrl: 'd', mcpUrl: 'm' });
  assert.match(r, /it cannot read cookies/);
  assert.match(r, /deleted after 1 h 30 min/);
  assert.match(r, /```js\n/);
  assert.ok(!r.includes('PROXY_PASSWORD'));
});
