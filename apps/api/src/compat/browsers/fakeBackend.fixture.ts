// A BrowserBackend for tests: the native /v1/browsers contract, in memory. Every browser is
// handed the same CDP URL (`cdp`: a local Chromium's browser endpoint in the contract test, a
// dummy elsewhere). With `chromium` set, a profile is real: a save reads the browser's cookies
// over CDP, a create with the profile clears and loads them, and a delete clears them, so one
// Chromium stands in for a browser per session.
//
// `serves` is what the simulated native API knows of the optional create fields
// (types.ts OPTIONAL_NATIVE_FIELDS); one it does not know is refused as a strict native body
// refuses it, so the vendor layers' fallbacks run as they do against an older deployment.

import { ulid } from 'ulid';
import { cdpPages } from './core/cdpPages';
import { BrowserCompatError, NativeFieldUnsupported } from './core/errors';
import {
  OPTIONAL_NATIVE_FIELDS, type BrowserBackend, type LiveMode, type NativeBrowser, type NativeCreate,
  type NativeProfile, type OptionalNativeField,
} from './core/types';

type Cookie = Record<string, unknown>;
type Profile = NativeProfile & { cookies: Cookie[] };

export type FakeOptions = {
  orgId?: string;
  cdp?: string;
  chromium?: boolean;
  serves?: OptionalNativeField[];
  regions?: string[];
  /** Make the next saveProfile fail with this error. */
  failSave?: BrowserCompatError | null;
  /** List pages say they merged other regions (a multi-region organization). */
  fanout?: boolean;
};

export type Call = { op: string; args: unknown[] };

async function cdpCall(url: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const t = setTimeout(() => { ws.close(); reject(new Error(`${method}: no answer`)); }, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== 1) return;
      clearTimeout(t); ws.close();
      if (m.error) reject(new Error(m.error.message)); else resolve(m.result);
    };
    ws.onerror = () => { clearTimeout(t); reject(new Error(`${method}: connection failed`)); };
  });
}

export class FakeBackend implements BrowserBackend {
  readonly orgId: string;
  readonly browsers = new Map<string, NativeBrowser & { persistInto?: string }>();
  readonly profiles = new Map<string, Profile>();
  readonly calls: Call[] = [];
  readonly creates: NativeCreate[] = [];
  opts: FakeOptions;

  constructor(opts: FakeOptions = {}) {
    this.opts = opts;
    this.orgId = opts.orgId ?? 'org_fake';
  }

  private cdp(): string { return this.opts.cdp ?? 'ws://127.0.0.1:9/devtools/browser/fake'; }
  private log(op: string, ...args: unknown[]) { this.calls.push({ op, args }); }
  private browser(id: string) {
    const b = this.browsers.get(id);
    if (!b) throw new BrowserCompatError(404, 'browser not found', { code: 'not_found' });
    return b;
  }
  private profile(id: string) {
    const p = this.profiles.get(id);
    if (!p) throw new BrowserCompatError(404, 'browser profile not found', { code: 'not_found' });
    return p;
  }
  private view(b: NativeBrowser): NativeBrowser {
    const { persistInto: _p, ...v } = b as NativeBrowser & { persistInto?: string };
    return structuredClone(v);
  }

  /** Idempotency-Key → the browser its first create made: a repeat answers that browser, as the
   *  native create replays (browsers/service.ts replay). */
  readonly idempotent = new Map<string, string>();

  async create(body: NativeCreate, o?: { idempotencyKey?: string }) {
    this.log('create', body, o);
    const replayed = o?.idempotencyKey ? this.idempotent.get(o.idempotencyKey) : undefined;
    if (replayed) return { ...this.view(this.browser(replayed)), cdp_url: this.cdp() };
    const serves = new Set(this.opts.serves ?? []);
    const unknown = (Object.keys(body) as string[]).filter((k) => (OPTIONAL_NATIVE_FIELDS as readonly string[]).includes(k) && !serves.has(k as OptionalNativeField));
    if (unknown.length) throw new NativeFieldUnsupported(unknown as OptionalNativeField[], `body: Unrecognized key: "${unknown[0]}"`);
    if (body.persist && !body.profile_id) throw new BrowserCompatError(400, 'persist needs profile_id', { code: 'bad_request' });
    if (body.region && !(this.opts.regions ?? ['eu-west', 'us-east']).includes(body.region)) {
      throw new BrowserCompatError(400, `unknown region '${body.region}'`, { code: 'bad_request' });
    }
    if (body.profile_id) this.profile(body.profile_id);
    this.creates.push(structuredClone(body));
    const now = new Date();
    const id = `brw_${ulid()}`;
    const b: NativeBrowser & { persistInto?: string } = {
      id, name: body.name ?? null, status: 'running', sandbox_id: `sbx_${ulid()}`, headful: !!body.headful,
      region: body.region ?? 'eu-west', idle_timeout_minutes: body.idle_timeout_minutes ?? 0,
      max_duration_minutes: body.max_duration_minutes ?? null, on_expire: body.on_expire ?? null,
      expires_at: body.max_duration_minutes ? new Date(now.getTime() + body.max_duration_minutes * 60_000).toISOString() : null,
      proxy: body.proxy ? { type: body.proxy.type, server: body.proxy.type === 'custom' ? body.proxy.server.replace(/\/\/[^@]*@/, '//') : null, authenticated: false, exit_ip: null, country: body.proxy.country ?? null, timezone: null, locale: null } : null,
      web_bot_auth: !!body.web_bot_auth, metadata: { ...(body.metadata ?? {}) }, last_error: null,
      created_at: now.toISOString(), updated_at: now.toISOString(), started_in_ms: 900,
      usage: { egress_bytes: 0, residential_bytes: 0 },
      ...(serves.has('viewport') ? { viewport: body.viewport ?? null } : {}),
      ...(serves.has('solve_captchas') ? { solve_captchas: !!body.solve_captchas } : {}),
      ...(serves.has('persist') ? { profile_id: body.profile_id ?? null, persist: !!body.persist } : {}),
    };
    if (body.persist && serves.has('persist')) b.persistInto = body.profile_id;
    this.browsers.set(id, b);
    if (o?.idempotencyKey) this.idempotent.set(o.idempotencyKey, id);
    if (this.opts.chromium) {
      await cdpCall(this.cdp(), 'Storage.clearCookies');
      const p = body.profile_id ? this.profiles.get(body.profile_id) : undefined;
      if (p?.cookies.length) await cdpCall(this.cdp(), 'Storage.setCookies', { cookies: p.cookies });
    }
    return { ...this.view(b), cdp_url: this.cdp(), cdp_url_expires_at: new Date(now.getTime() + 3600_000).toISOString() };
  }

  async get(id: string) { this.log('get', id); return this.view(this.browser(id)); }

  async list(q: { limit: number; offset: number; metadata?: Record<string, string> }) {
    this.log('list', q);
    const all = [...this.browsers.values()]
      .filter((b) => b.status !== 'deleted')
      .filter((b) => Object.entries(q.metadata ?? {}).every(([k, v]) => b.metadata[k] === v))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1));
    const rows = all.slice(q.offset, q.offset + q.limit).map((b) => this.view(b));
    return { rows, total: all.length, has_more: q.offset + rows.length < all.length, ...(this.opts.fanout ? { fanout: true } : {}) };
  }

  async delete(id: string) {
    this.log('delete', id);
    const b = this.browser(id);
    if (b.status === 'deleted') return;
    if (b.persistInto) await this.capture(b.persistInto);
    b.status = 'deleted';
    b.updated_at = new Date().toISOString();
    if (this.opts.chromium) await cdpCall(this.cdp(), 'Storage.clearCookies');
  }

  async cdpUrl(id: string, ttlSeconds?: number) {
    this.log('cdpUrl', id, ttlSeconds);
    const b = this.browser(id);
    if (!['running', 'paused', 'pausing', 'resuming'].includes(b.status)) {
      throw new BrowserCompatError(409, `browser is ${b.status}`, { code: 'browser_not_running' });
    }
    return { cdp_url: this.cdp(), expires_at: new Date(Date.now() + (ttlSeconds ?? 3600) * 1000).toISOString() };
  }

  async liveUrl(id: string, mode: LiveMode, ttlSeconds?: number) {
    this.log('liveUrl', id, mode, ttlSeconds);
    const { cdp_url, expires_at } = await this.cdpUrl(id, ttlSeconds);
    const link = `lvl_${ulid()}`;
    return { id: link, mode, url: `https://app.example.test/live#${cdp_url}?link=${link}&mode=${mode}`, cdp_url, expires_at };
  }

  async pages(id: string) {
    this.log('pages', id);
    this.browser(id);
    return this.opts.chromium ? cdpPages(this.cdp()) : [{ id: 'T1', url: 'about:blank', title: '' }];
  }

  private async capture(profileId: string) {
    const p = this.profile(profileId);
    p.cookies = this.opts.chromium ? ((await cdpCall(this.cdp(), 'Storage.getCookies')).cookies ?? []) : [{ name: 'fake', value: '1' }];
    p.saved_at = new Date().toISOString();
  }

  async saveProfile(browserId: string, profileId: string) {
    this.log('saveProfile', browserId, profileId);
    const b = this.browser(browserId);
    if (this.opts.failSave) { const e = this.opts.failSave; this.opts.failSave = null; throw e; }
    if (b.status !== 'running') throw new BrowserCompatError(409, `browser is ${b.status}; a profile is saved from a running browser`, { code: 'browser_not_running' });
    await this.capture(profileId);
  }

  async createProfile(input: { name: string; metadata?: Record<string, string> }) {
    this.log('createProfile', input);
    if ([...this.profiles.values()].some((p) => p.name === input.name)) {
      throw new BrowserCompatError(409, `a browser profile named "${input.name}" already exists`, { code: 'name_taken' });
    }
    const now = new Date().toISOString();
    const p: Profile = { id: `bpf_${ulid()}`, name: input.name, metadata: input.metadata ?? {}, saved_at: null, created_at: now, updated_at: now, cookies: [] };
    this.profiles.set(p.id, p);
    const { cookies: _c, ...v } = p;
    return v;
  }

  async listProfiles(q: { limit: number; offset?: number; metadata?: Record<string, string> }) {
    this.log('listProfiles', q);
    const offset = q.offset ?? 0;
    return [...this.profiles.values()]
      .filter((p) => Object.entries(q.metadata ?? {}).every(([k, v]) => p.metadata[k] === v))
      .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? 1 : -1))
      .slice(offset, offset + q.limit)
      .map(({ cookies: _c, ...v }) => structuredClone(v));
  }

  async getProfile(id: string) {
    this.log('getProfile', id);
    const { cookies: _c, ...v } = this.profile(id);
    return v;
  }

  async deleteProfile(id: string) {
    this.log('deleteProfile', id);
    this.profile(id);
    this.profiles.delete(id);
  }

  async updateProfile(id: string, patch: { metadata: Record<string, string> }) {
    this.log('updateProfile', id, patch);
    const p = this.profile(id);
    p.metadata = { ...patch.metadata };
    p.updated_at = new Date().toISOString();
    const { cookies: _c, ...v } = p;
    return structuredClone(v);
  }

  ops(): string[] { return this.calls.map((c) => c.op); }
}
