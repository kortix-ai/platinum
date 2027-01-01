// The slice of the public Platinum API the scorecard uses: create, list by tag, delete browsers.
// The key is read once from a file (or an environment variable) and only ever sent as a header.
// A browser's cdp_url is a credential too: callers keep it in memory and never log it.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

const UA = 'platinum-camo-scorecard/1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface BrowserRow { id: string; name?: string; status?: string; cdp_url?: string; proxy?: { type?: string; country?: string | null; exit_ip?: string | null; timezone?: string | null } | null; headful?: boolean; last_error?: unknown }
export interface Res<T = any> { status: number; body: T; ms: number }

export function readKey(opts: { keyFile?: string; keyEnv?: string }): string {
  if (opts.keyFile) {
    const p = opts.keyFile.replace(/^~(?=\/)/, homedir());
    const k = readFileSync(p, 'utf8').trim();
    if (!k) throw new Error(`--key-file ${p} is empty`);
    return k;
  }
  if (opts.keyEnv) {
    const k = (process.env[opts.keyEnv] ?? '').trim();
    if (!k) throw new Error(`--key-env ${opts.keyEnv}: the variable is empty`);
    return k;
  }
  throw new Error('give --key-file <path> or --key-env <NAME>');
}

/** Anything that looks like a URL with a secret in it (a cdp_url, a proxy) is cut from text before it is logged. */
export const scrub = (s: string) => s.replace(/wss?:\/\/\S+/g, '<ws-url>').replace(/\b(\w+:\/\/)[^/\s:@]+:[^@\s]+@/g, '$1<cred>@');

export class Api {
  readonly base: string;
  private readonly key: string;
  /** Pause between create retries (tests shorten it). */
  retryDelayMs = 5000;
  constructor(base: string, key: string) {
    const u = new URL(base);
    this.key = key;
    if (u.protocol !== 'https:' && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) throw new Error('--api must be https (or localhost)');
    this.base = base.replace(/\/+$/, '');
  }

  async req<T = any>(method: string, path: string, body?: unknown, o: { timeoutMs?: number; idem?: string } = {}): Promise<Res<T>> {
    const t0 = Date.now();
    const headers: Record<string, string> = { authorization: `Bearer ${this.key}`, 'user-agent': UA, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (o.idem) headers['idempotency-key'] = o.idem;
    const r = await fetch(this.base + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(o.timeoutMs ?? 60_000),
    });
    const text = await r.text();
    let b: any = text; try { b = JSON.parse(text); } catch { /* an edge error page */ }
    return { status: r.status, body: b, ms: Date.now() - t0 };
  }

  /**
   * POST /v1/browsers. A create waits for Chromium (up to ~3.5 min), and an edge may cut it with
   * a 502/504 (at ~90 s on Development) while the browser is still being made, so a cut connection
   * or an edge 5xx is retried with the same Idempotency-Key: the retry answers with that same browser
   * instead of a second one. The API's own answer (JSON with a `code`, even a 5xx) is returned as is.
   */
  async createBrowser(body: Record<string, unknown>, idem: string): Promise<Res<BrowserRow>> {
    let last: Res<BrowserRow> | undefined;
    for (let i = 0; i < 6; i++) {
      try {
        last = await this.req<BrowserRow>('POST', '/v1/browsers', body, { timeoutMs: 270_000, idem });
        // A retry that reaches the API while the first create is still making the browser: 409
        // in_progress. The browser is on its way; ask again with the same key.
        const inProgress = last.status === 409 && (last.body as any)?.code === 'in_progress';
        // The API's own verdict carries `code`; an edge's 502/504 (an HTML page, or Cloudflare's JSON) does not.
        if (!inProgress && (last.status < 500 || (typeof last.body === 'object' && last.body && 'code' in last.body))) return last;
      } catch (e: any) {
        last = { status: 0, body: { error: scrub(String(e?.message ?? e)) } as any, ms: 0 };
      }
      await sleep(this.retryDelayMs);
    }
    return last!;
  }

  /**
   * An existing browser, with a freshly minted cdp_url (POST /:id/cdp-url, no rotation: the
   * owner's own URL keeps working). For --browser-id: score a browser someone else made.
   */
  async existingBrowser(id: string): Promise<BrowserRow> {
    if (!/^brw_[0-9A-Za-z]{10,40}$/.test(id)) throw new Error('--browser-id must look like brw_...');
    const g = await this.req<BrowserRow>('GET', `/v1/browsers/${id}`);
    if (g.status !== 200) throw new Error(`get ${id} -> ${g.status} ${scrub(JSON.stringify(g.body)).slice(0, 160)}`);
    if (g.body.status && g.body.status !== 'running') throw new Error(`${id} is ${g.body.status}, not running`);
    const c = await this.req<{ cdp_url?: string }>('POST', `/v1/browsers/${id}/cdp-url`, { ttl_seconds: 3600 });
    if (c.status !== 200 || !c.body?.cdp_url) throw new Error(`cdp-url ${id} -> ${c.status}`);
    return { ...g.body, cdp_url: c.body.cdp_url };
  }

  /** Every live browser with these metadata tags (the run's sweep). */
  async listTagged(match: Record<string, string>): Promise<BrowserRow[]> {
    const q = Object.entries(match).map(([k, v]) => `metadata[${encodeURIComponent(k)}]=${encodeURIComponent(v)}`).join('&');
    const r = await this.req<{ rows: BrowserRow[] }>('GET', `/v1/browsers?limit=200&${q}`);
    if (r.status !== 200) throw new Error(`list browsers -> ${r.status}`);
    return r.body.rows ?? [];
  }

  /** DELETE, retried: 200 and 404 both mean gone. */
  async deleteBrowser(id: string): Promise<boolean> {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await this.req('DELETE', `/v1/browsers/${encodeURIComponent(id)}`, undefined, { timeoutMs: 120_000 });
        if (r.status < 300 || r.status === 404) return true;
      } catch { /* retried */ }
      await sleep(3000);
    }
    return false;
  }
}
