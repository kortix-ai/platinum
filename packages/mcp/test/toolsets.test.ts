// Toolsets pick the product areas a server registers, orthogonal to the permission groups. Every tool belongs to
// exactly one area, and a server built with some areas lists only their tools (within the granted groups).
import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, routeMock } from './helpers.js';
import { ALL_PERMISSIONS, ALL_TOOLSETS, DEFAULT_PERMISSIONS, toolsetOf, type Permission, type Toolset } from '../src/server.js';
import { DEFAULT_GROUPS, DEFAULT_TOOLSETS, registersAnyTool, TOOLSET_GROUPS } from '../src/toolsets.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

async function listed(opts: { permissions?: Permission[]; toolsets?: Toolset[] }): Promise<string[]> {
  const { client, close } = await connectServer(pt(routeMock([]).fetch), opts);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  await close();
  return names;
}

describe('toolsets', () => {
  it('every tool of the full grant is in one known area, and each area has tools', async () => {
    const all = await listed({ permissions: [...ALL_PERMISSIONS], toolsets: [...ALL_TOOLSETS] });
    const byArea = new Map<Toolset, string[]>();
    for (const name of all) byArea.set(toolsetOf(name), [...(byArea.get(toolsetOf(name)) ?? []), name]);
    expect([...byArea.keys()].sort()).toEqual([...ALL_TOOLSETS].sort());
    expect(byArea.get('browser')!.every((n) => n.startsWith('browser_'))).toBe(true);
    expect(byArea.get('secrets')).toContain('sandbox_secrets_list');
    expect(byArea.get('volumes')).toContain('sandbox_volume_commit');
    expect(byArea.get('apps')!.every((n) => n.startsWith('app_'))).toBe(true);
  });

  it('a server built with some areas lists exactly the granted tools of those areas', async () => {
    const full = await listed({ permissions: [...ALL_PERMISSIONS], toolsets: [...ALL_TOOLSETS] });
    for (const areas of [['sandbox'], ['browser'], ['apps'], ['sandbox', 'volumes', 'runners']] as Toolset[][]) {
      const got = await listed({ permissions: [...ALL_PERMISSIONS], toolsets: areas });
      expect(got).toEqual(full.filter((n) => areas.includes(toolsetOf(n))));
    }
  });

  it('is orthogonal to the permission groups: a read-only lean server keeps only read tools of its areas', async () => {
    const readOnly = await listed({ permissions: ['read'] });
    const lean = await listed({ permissions: ['read'], toolsets: ['sandbox', 'volumes', 'runners'] });
    expect(lean).toEqual(readOnly.filter((n) => ['sandbox', 'volumes', 'runners'].includes(toolsetOf(n))));
    expect(lean.some((n) => n.startsWith('browser_') || n.startsWith('secret_'))).toBe(false);
    expect(lean).toContain('sandbox_list');
  });

  it('no toolsets option registers every area but apps, which loads only when named', async () => {
    const def = await listed({ permissions: [...ALL_PERMISSIONS] });
    expect(def.some((n) => n.startsWith('browser_'))).toBe(true);
    expect(def.some((n) => n.startsWith('app_'))).toBe(false);
    expect(DEFAULT_TOOLSETS).toEqual(ALL_TOOLSETS.filter((t) => t !== 'apps'));
    expect(def).toEqual(await listed({ permissions: [...ALL_PERMISSIONS], toolsets: [...DEFAULT_TOOLSETS] }));
  });

  it('TOOLSET_GROUPS and DEFAULT_GROUPS match what the server really registers', async () => {
    expect([...DEFAULT_GROUPS]).toEqual(DEFAULT_PERMISSIONS);
    const real: Record<string, Set<string>> = {};
    for (const g of ALL_PERMISSIONS) {
      for (const n of await listed({ permissions: [g], toolsets: [...ALL_TOOLSETS] })) (real[toolsetOf(n)] ??= new Set()).add(g);
    }
    for (const t of ALL_TOOLSETS) expect([...real[t]].sort()).toEqual([...TOOLSET_GROUPS[t]].sort());
  });

  it('registersAnyTool is true exactly when a server would list a tool', async () => {
    for (const toolsets of [['runners'], ['secrets'], ['sandbox'], ['apps'], ['volumes', 'secrets']] as Toolset[][]) {
      for (const permissions of [['write'], ['exec'], ['solve'], ['read']] as Permission[][]) {
        // A server with no tool has no tools/list handler at all: the call fails with Method not found.
        const any = await listed({ permissions, toolsets }).then((names) => names.length > 0, () => false);
        expect(registersAnyTool(permissions, toolsets)).toBe(any);
      }
    }
    expect(registersAnyTool(undefined, undefined)).toBe(true);
  });
});

