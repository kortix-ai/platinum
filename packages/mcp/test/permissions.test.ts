// T1 — least-privilege permission defaults (S1).
// The fresh default is read,exec,write (manage EXCLUDED): a bare `pt mcp start`
// can read/run/write but cannot create, delete, or expose infrastructure until
// the operator grants manage explicitly. Driven through the real MCP protocol.

import { describe, it, expect } from 'bun:test';
import { Platinum } from '@platinum-dev/sdk';
import { connectServer, callTool, routeMock } from './helpers.js';
import { ALL_PERMISSIONS, DEFAULT_PERMISSIONS } from '../src/server.js';

const pt = (f: typeof fetch) => new Platinum({ token: 'x', apiUrl: 'http://mock', fetch: f });

// The complete tool set by group (current scope).
const READ = ['fs_list', 'fs_read', 'fs_search', 'fs_stat', 'sandbox_list', 'template_list',
  'secret_list', 'secret_get', 'sandbox_secrets_list',
  'volume_list', 'volume_ls', 'volume_read', 'volume_history',
  'browser_list', 'browser_get', 'browser_credential_list', 'runner_caches_list'];
const EXEC = ['run_command', 'run_code', 'computer_screenshot', 'computer_action',
  'browser_pause', 'browser_resume', 'browser_navigate', 'browser_read_page', 'browser_screenshot',
  'browser_click', 'browser_type', 'browser_press_key', 'browser_evaluate', 'browser_wait_for',
  'browser_tab_list', 'browser_tab_new', 'browser_tab_switch', 'browser_tab_close', 'browser_captcha_detect', 'browser_login',
  'browser_downloads', 'browser_download_read',
  'runner_run'];
const WRITE = ['fs_write', 'fs_mkdir', 'fs_delete',
  'volume_write', 'volume_remove', 'volume_move', 'sandbox_volume_commit', 'sandbox_volume_pull', 'browser_upload'];
const MANAGE = ['sandbox_create', 'sandbox_delete', 'sandbox_expose',
  'sandbox_unexpose', 'sandbox_revoke_exposure', 'sandbox_set_egress',
  'secret_bind', 'secret_unbind', 'secret_delete',
  'volume_create', 'volume_delete', 'volume_restore', 'volume_fork', 'volume_convert',
  'browser_create', 'browser_delete', 'browser_load_profile', 'browser_live_url', 'runner_create', 'runner_finish'];
// Opt-in like manage: solving a CAPTCHA can break a site's terms.
const SOLVE = ['browser_captcha_solve', 'browser_captcha_solve_billed'];

describe('T1 permission defaults', () => {
  it('T1.1 default (no opts) registers exactly read+exec+write — manage ABSENT', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch)); // no opts → DEFAULT_PERMISSIONS
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ, ...EXEC, ...WRITE].sort());
    for (const t of [...MANAGE, ...SOLVE]) expect(names).not.toContain(t);
    await close();
  });

  it('T1.2 {permissions:["manage"]} registers only the manage tools', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['manage'] });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...MANAGE].sort());
    expect(names.length).toBe(MANAGE.length);
    await close();
  });

  it('T1.3 ALL_PERMISSIONS registers every tool', async () => {
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ALL_PERMISSIONS });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ, ...EXEC, ...WRITE, ...MANAGE, ...SOLVE].sort());
    expect(names.length).toBe(READ.length + EXEC.length + WRITE.length + MANAGE.length + SOLVE.length);
    await close();
  });

  it('T1.4 DEFAULT_PERMISSIONS is read,exec,write (no manage) and is an exact allowlist', async () => {
    // buildServer treats permissions as an exact allowlist: a group absent from
    // the set never registers. (parsePermissions' CSV/case tolerance + bogus
    // rejection is CLI-layer — cli/src/commands/mcp.ts — and validated there.)
    expect(DEFAULT_PERMISSIONS).toEqual(['read', 'exec', 'write']);
    expect(DEFAULT_PERMISSIONS).not.toContain('manage');
    expect(DEFAULT_PERMISSIONS).not.toContain('solve');
    const m = routeMock([]);
    const { client, close } = await connectServer(pt(m.fetch), { permissions: ['read'] });
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([...READ].sort());
    await close();
  });

  it('T1.5 calling sandbox_create under the default is a tool-not-found — zero SDK calls', async () => {
    const m = routeMock([]); // any SDK call would throw "no route"
    const { client, close } = await connectServer(pt(m.fetch)); // default: no manage
    // An unregistered tool is refused by the protocol (isError "Tool not found"),
    // and the handler never runs → no control-plane traffic.
    const res = await callTool(client, 'sandbox_create', {});
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found/i);
    expect(m.calls.length).toBe(0);
    await close();
  });
});
