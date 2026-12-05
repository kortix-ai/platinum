// docs/agents.md tells an agent user which tools each permission group registers and how many a fresh setup gets.
// On 2026-11-16 it said "read,exec,write (11 tools)" and described the groups without the secret and volume tools,
// while `pt mcp start --permissions read,exec,write` (published pt 0.8.1) listed 23. This reads the doc's group table
// and compares every row with what the server registers for that group alone.
import { describe, it, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, routeMock } from './helpers.js';
import { ALL_PERMISSIONS, DEFAULT_PERMISSIONS, type Permission } from '../src/server.js';

const DOC = readFileSync(join(import.meta.dir, '..', '..', '..', 'docs', 'agents.md'), 'utf8');
const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

async function registered(permissions: Permission[]): Promise<string[]> {
  const { client, close } = await connectServer(pt(routeMock([]).fetch), { permissions });
  // Browser tools are not in a published release yet, so the docs leave them out.
  const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => !n.startsWith('browser_')).sort();
  await close();
  return names;
}

describe('docs/agents.md tool table', () => {
  // solve only registers browser tools.
  for (const group of ALL_PERMISSIONS.filter((g) => g !== 'solve')) {
    it(`the ${group} row names exactly the tools the ${group} group registers`, async () => {
      const row = DOC.split('\n').find((l) => l.startsWith(`| \`${group}\` |`));
      expect(row, `docs/agents.md has a row for ${group}`).toBeTruthy();
      const documented = [...row!.split('|')[3].matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).sort();
      expect(documented).toEqual(await registered([group]));
    });
  }

  it('the fresh-setup count is what the default grant registers', async () => {
    const m = DOC.match(/The default grant is `([a-z,]+)`, which gives (\d+) tools/);
    expect(m, 'docs/agents.md states the default grant and its tool count').toBeTruthy();
    expect(m![1]).toBe(DEFAULT_PERMISSIONS.join(','));
    expect(Number(m![2])).toBe((await registered([...DEFAULT_PERMISSIONS])).length);
  });
});
