// The New browser panel's Connect column (NewBrowserPanel.tsx): code that starts the browser the form
// describes, connects to it with the chosen client, prints its id and a live view URL, and deletes it at the
// end, whatever happens in between. Pure, so test/browser-connect.test.ts runs every language and client
// against every kind of body.
//
// The code never prints the CDP URL: it controls the browser (without Restricted CDP, its cookies too), so it
// stays in a variable the client reads, out of terminals and logs. Copy for agents says the same.
//
// Written for the clients people can install today (PUBLISHED). Their browsers.create() sends only a few
// options (name, idle_timeout_minutes, region; Python also profile_id) and neither has live-url, so the code
// posts the panel's body through the SDK's own request(), which sends any body with the SDK's auth, retries
// and base URL. Secrets never appear in the code: the API key is read from PLATINUM_API_KEY and a proxy
// password from PROXY_PASSWORD, and every language stops before the create when PROXY_PASSWORD is not set
// (Python's KeyError, the shell's set -u, a throw in JavaScript), never starting a browser whose proxy
// cannot authenticate.

import { PASSWORD_ENV, type CreateBody } from './browser-create';

export const LANGS = ['python', 'javascript', 'curl'] as const;
export type Lang = (typeof LANGS)[number];
export const CLIENTS = ['cdp', 'playwright', 'puppeteer', 'browser-use'] as const;
export type Client = (typeof CLIENTS)[number];

export const LANG_LABEL: Record<Lang, string> = { python: 'Python', javascript: 'JavaScript', curl: 'cURL' };
export const CLIENT_LABEL: Record<Client, string> = { cdp: 'CDP', playwright: 'Playwright', puppeteer: 'Puppeteer', 'browser-use': 'browser-use' };

/** The environment variable copied code reads the API key from. The key itself is never in the code. */
export const KEY_ENV = 'PLATINUM_API_KEY';
/** The API the SDKs call when told nothing else; another origin is written into the code. */
export const DEFAULT_API = 'https://api.platinum.dev';
/** The releases on PyPI and npm the code is written for. */
export const PUBLISHED = { python: 'platinum-sdk 0.8.0', javascript: '@platinum-dev/sdk 0.10.1' } as const;
/** The model the browser-use example runs (Pydantic AI's provider:model form, which browser-use 1.0 takes). */
export const BROWSER_USE_MODEL = 'anthropic:claude-opus-5-5';
/** How long the create may wait: Chromium is usually ready in about a second, and the API holds up to ~3.5 min. */
const CREATE_WAIT_S = 300;
const PAGE = 'https://example.com';

/** Why a client has no code in a language, or null. cURL connects no client, so every client fits it. */
export function unavailable(lang: Lang, client: Client): string | null {
  if (lang === 'python' && client === 'puppeteer') return 'Puppeteer is a Node.js library: pick JavaScript, or Playwright in Python.';
  if (lang === 'javascript' && client === 'browser-use') return 'browser-use is a Python library: pick Python.';
  return null;
}

/** The client to show in `lang`: the chosen one, else Playwright, which every language has. */
export const clientIn = (lang: Lang, client: Client): Client => (unavailable(lang, client) ? 'playwright' : client);

export type Snippet = {
  /** A file name for the code block's header. */
  file: string;
  /** The CodeTabs grammar. */
  grammar: 'python' | 'typescript' | 'bash';
  install: string;
  code: string;
  /** The environment variables the code reads, the API key first. */
  env: string[];
};

export type SnippetInput = { lang: Lang; client: Client; body: CreateBody; apiUrl?: string };

// ── values as code ──────────────────────────────────────────────────────────

const ENV = Symbol('env');
/** The jq variable a curl script reads the proxy password into. */
const PASSWORD_VAR = '$password';
type EnvRef = { [ENV]: string };
const isEnv = (v: unknown): v is EnvRef => typeof v === 'object' && v !== null && ENV in v;

/** The body as the code shows it: a proxy password becomes a read of PROXY_PASSWORD. */
function shown(body: CreateBody): Record<string, unknown> {
  const p = body.proxy;
  if (p?.type === 'custom' && p.password !== undefined) return { ...body, proxy: { ...p, password: { [ENV]: PASSWORD_ENV } } };
  return { ...body };
}

// Three ways to write a value: Python, JavaScript and JSON. How a key and a leaf are written, how an inline
// object opens and closes, and whether a broken one's last field takes a comma (JSON's may not).
type Style = { key: (k: string) => string; leaf: (v: unknown) => string; open: string; close: string; trailing: boolean };

const IDENT = /^[A-Za-z_$][\w$]*$/;
const PY: Style = {
  key: (k) => JSON.stringify(k),
  leaf: (v) => (isEnv(v) ? `os.environ["${v[ENV]}"]` : v === null || v === undefined ? 'None' : typeof v === 'boolean' ? (v ? 'True' : 'False') : JSON.stringify(v)),
  open: '{', close: '}', trailing: true,
};
const JS: Style = {
  // __proto__ is computed: written plainly or quoted, a literal sets the object's prototype with it instead of a
  // property, and the tag would vanish.
  key: (k) => (k === '__proto__' ? `[${JSON.stringify(k)}]` : IDENT.test(k) ? k : JSON.stringify(k)),
  leaf: (v) => (isEnv(v) ? `process.env.${v[ENV]}` : v === null || v === undefined ? 'null' : JSON.stringify(v)),
  open: '{ ', close: ' }', trailing: true,
};
/** JSON, with a proxy password as the jq variable $password (curl). */
const JSON_STYLE: Style = { key: (k) => JSON.stringify(k), leaf: (v) => (isEnv(v) ? PASSWORD_VAR : JSON.stringify(v)), open: '{', close: '}', trailing: false };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && !isEnv(v);
/** Whether the body as shown reads the proxy password from the environment. */
const readsPassword = (body: Record<string, unknown>) => Object.values(body).some((v) => isObject(v) && Object.values(v).some(isEnv));

function inline(v: unknown, st: Style): string {
  if (Array.isArray(v)) return `[${v.map((x) => inline(x, st)).join(', ')}]`;
  if (!isObject(v)) return st.leaf(v);
  const e = Object.entries(v);
  return e.length ? `${st.open}${e.map(([k, x]) => `${st.key(k)}: ${inline(x, st)}`).join(', ')}${st.close}` : '{}';
}

/** The code's lines stay this short, so they read without scrolling in the panel's code block. */
const WIDTH = 72;

/**
 * A value as code: inline when it fits in what is left of the line (`used` columns are taken), else one
 * field per line, each indented one `step` further. `top` always breaks a non-empty object, so a body
 * reads one field per line.
 */
function pretty(v: unknown, st: Style, indent: string, step: string, used: number, top = false): string {
  const one = inline(v, st);
  if (!isObject(v) || !Object.keys(v).length || (!top && used + one.length <= WIDTH)) return one;
  const inner = indent + step;
  const entries = Object.entries(v);
  const lines = entries.map(([k, x], i) => {
    const head = `${inner}${st.key(k)}: `;
    return `${head}${pretty(x, st, inner, step, head.length + 1)}${st.trailing || i < entries.length - 1 ? ',' : ''}`;
  });
  return `{\n${lines.join('\n')}\n${indent}}`;
}

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// ── per language ────────────────────────────────────────────────────────────

const PY_INSTALL: Record<Client, string> = { cdp: 'websockets', playwright: 'playwright', puppeteer: '', 'browser-use': 'browser-use' };
const JS_INSTALL: Record<Client, string> = { cdp: '', playwright: 'playwright', puppeteer: 'puppeteer-core', 'browser-use': '' };

const indent = (code: string, by: string) => code.split('\n').map((l) => (l ? by + l : l)).join('\n');

function python(client: Client, body: Record<string, unknown>, apiUrl: string | undefined): string {
  const imports = {
    cdp: ['import json', 'import os', 'from platinum import Platinum', 'from websockets.sync.client import connect'],
    playwright: ['import os', 'from platinum import Platinum', 'from playwright.sync_api import sync_playwright'],
    'browser-use': ['import asyncio', 'import os', 'from browser_use import Agent, Browser', 'from platinum import Platinum'],
    puppeteer: [],
  }[client];
  const use = {
    cdp: [
      'with connect(browser["cdp_url"], max_size=None) as ws:',
      '    ws.send(json.dumps({',
      '        "id": 1,',
      '        "method": "Target.createTarget",',
      `        "params": {"url": "${PAGE}"},`,
      '    }))',
      '    while (reply := json.loads(ws.recv())).get("id") != 1:',
      '        pass',
      '    print("opened tab", reply["result"]["targetId"])',
    ],
    playwright: [
      'with sync_playwright() as p:',
      '    chrome = p.chromium.connect_over_cdp(browser["cdp_url"])',
      '    context = chrome.contexts[0]',
      '    page = context.pages[0] if context.pages else context.new_page()',
      `    page.goto("${PAGE}")`,
      '    print(page.title())',
    ],
    'browser-use': [
      'agent = Agent(',
      `    "Open ${PAGE} and report the page title.",`,
      `    llm="${BROWSER_USE_MODEL}",  # reads ANTHROPIC_API_KEY`,
      '    browser=Browser(cdp_url=browser["cdp_url"]),',
      ')',
      'print(asyncio.run(agent.run()).final_result())',
    ],
    puppeteer: [],
  }[client];
  const token = `token=os.environ["${KEY_ENV}"]`;
  return [
    ...imports,
    '',
    ...(apiUrl ? ['pt = Platinum(', `    ${token},`, `    api_url=${JSON.stringify(apiUrl)},`, ')'] : [`pt = Platinum(${token})`]),
    '',
    `# ${PUBLISHED.python}'s browsers.create() drops most options,`,
    '# so request() posts the whole body.',
    `browser = pt.request("POST", "/v1/browsers", json=${pretty(body, PY, '', '    ', 0, true)}, timeout=${CREATE_WAIT_S})`,
    'try:',
    '    live_path = f"/v1/browsers/{browser[\'id\']}/live-url"',
    '    live = pt.request("POST", live_path, json={"mode": "view"})',
    '    print("browser:", browser["id"])',
    '    print("live_url:", live["url"])',
    '',
    indent(use.join('\n'), '    '),
    'finally:',
    '    pt.browsers.delete(browser["id"])',
    '',
  ].join('\n');
}

function javascript(client: Client, body: Record<string, unknown>, apiUrl: string | undefined): string {
  const imports = {
    cdp: [],
    playwright: ['import { chromium } from "playwright";'],
    puppeteer: ['import puppeteer from "puppeteer-core";'],
    'browser-use': [],
  }[client];
  const use = {
    cdp: [
      '// Node.js 22 or later: WebSocket is built in.',
      'const ws = new WebSocket(browser.cdp_url);',
      'await new Promise((resolve, reject) => {',
      '  ws.onopen = resolve;',
      '  ws.onerror = reject;',
      '});',
      'const reply = new Promise((resolve) => {',
      '  ws.onmessage = (e) => {',
      '    const msg = JSON.parse(e.data);',
      '    if (msg.id === 1) resolve(msg);',
      '  };',
      '});',
      `const params = { url: "${PAGE}" };`,
      'ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params }));',
      'console.log("opened tab", (await reply).result.targetId);',
      'ws.close();',
    ],
    playwright: [
      'const chrome = await chromium.connectOverCDP(browser.cdp_url);',
      'const context = chrome.contexts()[0];',
      'const page = context.pages()[0] ?? (await context.newPage());',
      `await page.goto("${PAGE}");`,
      'console.log(await page.title());',
      'await chrome.close();',
    ],
    puppeteer: [
      'const chrome = await puppeteer.connect({',
      '  browserWSEndpoint: browser.cdp_url,',
      '  defaultViewport: null,',
      '});',
      'const page = (await chrome.pages())[0] ?? (await chrome.newPage());',
      `await page.goto("${PAGE}");`,
      'console.log(await page.title());',
      'await chrome.disconnect();',
    ],
    'browser-use': [],
  }[client];
  const token = `token: process.env.${KEY_ENV}`;
  // process.env.X of an unset X is undefined, which JSON drops: the browser would start with a proxy that
  // fails to authenticate. Stop first, as Python's os.environ[...] and the shell's set -u do.
  return [
    'import { Platinum } from "@platinum-dev/sdk";',
    ...imports,
    '',
    ...(readsPassword(body) ? [`if (!process.env.${PASSWORD_ENV}) {`, `  throw new Error("Set ${PASSWORD_ENV} to the proxy password.");`, '}'] : []),
    ...(apiUrl ? ['const pt = new Platinum({', `  ${token},`, `  apiUrl: ${JSON.stringify(apiUrl)},`, '});'] : [`const pt = new Platinum({ ${token} });`]),
    '',
    `// ${PUBLISHED.javascript}'s browsers.create() drops most options,`,
    '// so request() posts the whole body.',
    `const browser = await pt.request("POST", "/v1/browsers", ${pretty(body, JS, '', '  ', 0, true)}, { timeoutMs: ${CREATE_WAIT_S}_000 });`,
    'try {',
    '  const livePath = `/v1/browsers/${browser.id}/live-url`;',
    '  const live = await pt.request("POST", livePath, { mode: "view" });',
    '  console.log("browser:", browser.id);',
    '  console.log("live_url:", live.url);',
    '',
    indent(use.join('\n'), '  '),
    '} finally {',
    '  await pt.browsers.delete(browser.id);',
    '}',
    '',
  ].join('\n');
}

function curl(body: Record<string, unknown>, apiUrl: string): string {
  const withPassword = readsPassword(body);
  // The body as JSON; with a proxy password, a jq program that builds the same JSON around $password, so
  // the password is escaped as JSON and never typed into the command.
  const json = pretty(body, JSON_STYLE, '', '  ', 0, true);
  const create = withPassword
    ? [`body=$(jq -nc --arg password "$${PASSWORD_ENV}" ${shQuote(json)})`, `browser=$(curl -sS -X POST "$API/v1/browsers" -H "$AUTH" \\`, '  -H "Content-Type: application/json" \\', '  -d "$body")']
    : [`browser=$(curl -sS -X POST "$API/v1/browsers" -H "$AUTH" \\`, '  -H "Content-Type: application/json" \\', `  -d ${shQuote(json)})`];
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `API=${apiUrl}`,
    `AUTH="Authorization: Bearer $${KEY_ENV}"`,
    '',
    ...create,
    'id=$(jq -er .id <<<"$browser") || { echo "$browser" >&2; exit 1; }',
    `trap 'curl -sS -X DELETE "$API/v1/browsers/$id" -H "$AUTH" >/dev/null' EXIT`,
    '',
    'echo "browser: $id"',
    'curl -sS -X POST "$API/v1/browsers/$id/live-url" -H "$AUTH" \\',
    `  -H "Content-Type: application/json" -d '{"mode": "view"}' |`,
    `  jq -r '"live_url: " + .url'`,
    '',
    '# cdp_url controls the browser: hand it to your CDP client here,',
    '# and keep it out of logs.',
    'cdp_url=$(jq -r .cdp_url <<<"$browser")',
    'read -rp "Press Enter to delete the browser. "',
    '',
  ].join('\n');
}

/** The code for one language and client, for the body the form built. */
export function snippet({ lang, client: asked, body, apiUrl }: SnippetInput): Snippet {
  const client = clientIn(lang, asked);
  const api = apiUrl && apiUrl.replace(/\/+$/, '') !== DEFAULT_API ? apiUrl.replace(/\/+$/, '') : undefined;
  const b = shown(body);
  const env = [KEY_ENV, ...(body.proxy?.type === 'custom' && body.proxy.password !== undefined ? [PASSWORD_ENV] : [])];
  if (lang === 'python') {
    return {
      file: 'browser.py', grammar: 'python', code: python(client, b, api),
      install: ['pip install platinum-sdk', PY_INSTALL[client]].filter(Boolean).join(' '),
      env: client === 'browser-use' ? [...env, 'ANTHROPIC_API_KEY'] : env,
    };
  }
  if (lang === 'javascript') {
    return {
      file: 'browser.mjs', grammar: 'typescript', code: javascript(client, b, api),
      install: ['npm install @platinum-dev/sdk', JS_INSTALL[client]].filter(Boolean).join(' '), env,
    };
  }
  return { file: 'browser.sh', grammar: 'bash', code: curl(b, api ?? DEFAULT_API), install: 'brew install jq  # or: sudo apt install jq', env };
}

export type PromptInput = { snippet: Snippet; minutes: number; onExpire: 'pause' | 'delete'; restricted: boolean; docsUrl: string; mcpUrl: string };

/** "Copy for agents": what an AI agent needs to use this browser safely, then the code. */
export function agentPrompt({ snippet: s, minutes, onExpire, restricted, docsUrl, mcpUrl }: PromptInput): string {
  const fence = s.grammar === 'typescript' ? 'js' : s.grammar;
  const after = minutes < 60 ? `${minutes} min` : minutes % 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes / 60} h`;
  return [
    'Use a Platinum cloud browser for this task. The code below starts one with the settings I picked, prints its id and a live view URL, and deletes the browser when it ends.',
    '',
    `- The API key is in ${KEY_ENV}. Never print it or write it to a file.`,
    ...(s.env.includes(PASSWORD_ENV) ? [`- The proxy password is in ${PASSWORD_ENV}. Never print it either.`] : []),
    ...(s.env.includes('ANTHROPIC_API_KEY') ? ['- browser-use calls Claude with ANTHROPIC_API_KEY.'] : []),
    restricted
      ? '- The CDP URL drives the browser (it cannot read cookies). Keep it out of logs, files and messages.'
      : '- The CDP URL controls the browser, cookies included. Keep it out of logs, files and messages.',
    '- Send me the live view URL so I can watch.',
    `- The browser bills per second while it runs, and is ${onExpire === 'delete' ? 'deleted' : 'paused'} after ${after}. Delete it when you are done.`,
    `- Without CDP code: Platinum's MCP server at ${mcpUrl} (header "Authorization: Bearer $${KEY_ENV}") has browser tools, such as browser_navigate, browser_read_page, browser_click and browser_screenshot, that take the browser's id.`,
    `- Docs: ${docsUrl}`,
    '',
    `Install: ${s.install}`,
    '',
    '```' + fence,
    s.code.trimEnd(),
    '```',
    '',
  ].join('\n');
}
