// A lazily imported module is loaded once (importOnce.ts), and the create path's
// per-request import() calls go through it: in a local 100-create burst
// (2026-12-16, scripts/cp-cpu-burst.ts) the import() calls of a create and its
// running report cost 1.4-1.9% of the create's main-thread CPU (Bun resolves and
// looks the module up on every call).
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { importOnce } from './importOnce';

describe('importOnce', () => {
  test('loads on the first call and answers the same module after it', async () => {
    let loads = 0;
    const mod = { n: 1 };
    const get = importOnce(async () => { loads++; return mod; });
    expect(loads).toBe(0);
    const [a, b] = await Promise.all([get(), get()]);
    expect(await get()).toBe(mod);
    expect(a).toBe(mod);
    expect(b).toBe(mod);
    expect(loads).toBe(1);
  });

  test('a load that fails is tried again on the next call, as a bare import() would be', async () => {
    let loads = 0;
    const get = importOnce(async () => { if (++loads === 1) throw new Error('first load fails'); return 'ok'; });
    await expect(get()).rejects.toThrow('first load fails');
    expect(await get()).toBe('ok');
    expect(await get()).toBe('ok');
    expect(loads).toBe(2);
  });

  test('a real module: the namespace import() gives', async () => {
    const get = importOnce(() => import('./importOnce'));
    expect((await get()).importOnce).toBe(importOnce);
    expect(await get()).toBe(await get());
  });
});

describe("the create path's lazy imports go through importOnce", () => {
  const src = (file: string) => readFileSync(join(import.meta.dir, file), 'utf8');
  const count = (text: string, needle: string) => text.split(needle).length - 1;

  test("hosts.ts: every running report's exec route prime (and its drop) takes ./sandboxes from one importOnce", () => {
    const hosts = src('api/hosts.ts');
    expect(hosts).toContain("const sandboxesModule = importOnce(() => import('./sandboxes'));");
    expect(count(hosts, "import('./sandboxes')")).toBe(1);
    expect(count(hosts, '(await sandboxesModule()).armExecRoutePrime(')).toBe(2);
    expect(count(hosts, '(await sandboxesModule()).dropExecRoute(')).toBe(1);
    // A completion's, and a hot pause's end (hot-pause-ended, hotPause.ts).
    expect(count(hosts, '(await sandboxesModule()).invalidateSbx(')).toBe(2);
    // sandbox.state_updated (one-trip and ordinary completion) and template.state_updated.
    expect(hosts).toContain("const webhookEmitterModule = importOnce(() => import('../webhookEmitter'));");
    expect(count(hosts, "import('../webhookEmitter')")).toBe(1);
    expect(count(hosts, 'const { fireWebhook } = await webhookEmitterModule();')).toBe(4); // and the two-trip stop's
  });

  test("creditGateCache.ts: a gate read takes ./billingGate from one importOnce", () => {
    const gate = src('creditGateCache.ts');
    expect(gate).toContain("const billingGateModule = importOnce(() => import('./billingGate'));");
    expect(count(gate, "import('./billingGate')")).toBe(1);
  });

  test("sandboxes.ts: a create's spawn throttle imports rateLimit statically, its sandbox.created webhook from one importOnce", () => {
    const sandboxes = src('api/sandboxes.ts');
    expect(count(sandboxes, "import('../rateLimit')")).toBe(0);
    expect(sandboxes).toContain("const webhookEmitterModule = importOnce(() => import('../webhookEmitter'));");
    expect(count(sandboxes, "import('../webhookEmitter')")).toBe(1);
    // sandbox.created (cold and warm-pool) and sandbox.deleted.
    expect(count(sandboxes, 'webhookEmitterModule().then(')).toBe(3);
  });
});
