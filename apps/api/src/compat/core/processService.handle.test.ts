// A process handle is minted by the GUEST — the code running in the sandbox —
// and processService splices it into the path it dispatches in-process. The
// dispatcher's Request resolves dot segments before routing, so a raw handle of
// `../../sbx_OTHER` turned a vendor's process kill (DELETE
// /<id>/processes/<handle>) into DELETE /sbx_OTHER: a sandbox delete the caller
// never asked for, on a box the handle's author does not own. Found alongside
// security review H1 (compat-plane sandbox confinement).
//
// The dispatcher is stubbed to record the path it is handed, and that path is
// then resolved the way the real dispatcher's Request would resolve it.
//
// mock.module is process-global in bun; CI runs this file on its own.

import { describe, it, expect, mock, beforeEach } from 'bun:test';
import { CompatError } from './sandboxService';

mock.module('./sandboxService', () => ({
  CompatError,
  resolveFullId: async (_auth: any, id: string) => id,
}));

let paths: string[] = [];
mock.module('./dispatch', () => ({
  internalRequest: async (_auth: any, _method: string, path: string) => {
    paths.push(path);
    return { status: 200, body: {} };
  },
}));

const procs = await import('./processService');
const auth = { role: 'org', orgId: 'org_t', apiKeyId: 'key_t' } as any;
// What the in-process Request (dispatch.ts → Hono app.request) routes on.
const routed = (p: string) => new URL(`http://localhost${p}`).pathname;

beforeEach(() => { paths = []; });

describe('process handles stay inside their own path segment', () => {
  it('a real handle is dispatched unchanged', async () => {
    await procs.killProcess(auth, 'sbx_A', 'p_0123456789abcdef');
    expect(paths).toEqual(['/sbx_A/processes/p_0123456789abcdef']);
  });

  it('a traversal handle cannot route the kill to another sandbox', async () => {
    await procs.killProcess(auth, 'sbx_A', '../../sbx_OTHER');
    expect(paths.length).toBe(1);
    const p = routed(paths[0]!);
    expect(p.startsWith('/sbx_A/processes/')).toBe(true);
    expect(p).not.toBe('/sbx_OTHER');
  });

  it('every handle-addressed verb encodes the handle', async () => {
    const h = '../../sbx_OTHER/exec?';
    await procs.readProcessLogsResolved(auth, 'sbx_A', h);
    await procs.writeProcessStdin(auth, 'sbx_A', h, new Uint8Array([1]));
    await procs.signalProcess(auth, 'sbx_A', h, 15);
    await procs.resizeProcess(auth, 'sbx_A', h, 80, 24);
    expect(paths.length).toBe(4);
    for (const p of paths) {
      expect(routed(p).startsWith('/sbx_A/processes/'), p).toBe(true);
      expect(p, p).not.toContain('?');
    }
  });

  it('a dot-segment handle, which encoding leaves intact, is refused', async () => {
    for (const h of ['.', '..']) {
      await expect(procs.killProcess(auth, 'sbx_A', h)).rejects.toMatchObject({ status: 400 });
    }
    expect(paths).toEqual([]);
  });
});
