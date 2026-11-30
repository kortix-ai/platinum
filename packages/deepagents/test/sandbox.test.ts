import { expect, test } from 'bun:test';
import { PlatinumSandbox, createPlatinumSandboxFactory, createPlatinumSandboxFactoryFromSandbox } from '../src/index.js';

function fake() {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const files = new Map<string, Uint8Array>();
  let seq = 0;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body;
    calls.push({ method, path, body });
    const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { 'content-type': 'application/json' } });
    if (path.endsWith('/files')) {
      const p = url.searchParams.get('path')!;
      if (p.includes('denied')) return json({ error: 'Permission denied', code: 'permission_denied' }, 403);
      if (p === '/dir') return json({ error: 'Is a directory', code: 'is_directory' }, 400);
      if (p === '/invalid') return json({ error: 'invalid path', code: 'invalid_path' }, 400);
      if (method === 'PUT') { files.set(p, new Uint8Array(await new Response(init?.body).arrayBuffer())); return json({}); }
      return files.has(p) ? new Response(Buffer.from(files.get(p)!)) : json({ error: 'No such file or directory: not found', code: 'file_not_found' }, 404);
    }
    if (path.endsWith('/exec')) return json({ result: { stdout: 'hello\n', stderr: 'oops\n', exit_code: 7 } });
    if (method === 'DELETE') return json({});
    if (method === 'POST') return json({ id: `sbx_test${++seq}`, state: 'running' });
    return json({ id: path.split('/')[3], state: 'running' });
  }) as typeof fetch;
  return { calls, options: { fetch: fetcher, token: 'fake', apiUrl: 'https://fake.invalid', retries: 0 } };
}

test('create maps options, execute preserves output and exit, connect and delete lifecycle', async () => {
  const f = fake();
  const s = await PlatinumSandbox.create({ ...f.options, template: 'pt-base', cpu: 1, ramMb: 512, env: { A: 'b' }, commandTimeoutMs: 1234 });
  expect(f.calls[0]!.body).toMatchObject({ template: 'pt-base', cpu: 1, ram_mb: 512, env: { A: 'b' } });
  expect(await s.execute('echo hello; exit 7')).toEqual({ output: 'hello\noops\n', exitCode: 7, truncated: false });
  expect(f.calls.find(c => c.path.endsWith('/exec'))!.body).toEqual({ cmd: ['sh', '-c', 'echo hello; exit 7'], timeout_ms: 1234 });
  const connected = await PlatinumSandbox.connect(s.id, f.options);
  expect(connected.id).toBe(s.id);
  expect(createPlatinumSandboxFactoryFromSandbox(s)({} as never)).toBe(s);
  await s.close(); await s.close();
  expect(f.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
  await expect(s.execute('true')).rejects.toThrow('closed');
});

test('binary transfers preserve order and partial success with standard errors', async () => {
  const f = fake(); const s = await PlatinumSandbox.create(f.options);
  const bytes = new Uint8Array([0, 255, 10]);
  expect(await s.uploadFiles([['/nested/a', bytes], ['/denied', bytes], ['/ok', bytes]])).toEqual([
    { path: '/nested/a', error: null }, { path: '/denied', error: 'permission_denied' }, { path: '/ok', error: null },
  ]);
  const results = await s.downloadFiles(['/nested/a', '/missing', '/denied', '/dir', '/invalid', '/ok']);
  expect(results.map(r => r.error)).toEqual([null, 'file_not_found', 'permission_denied', 'is_directory', 'invalid_path', null]);
  expect(results[0]!.content).toEqual(bytes);
  expect(await s.uploadFiles([])).toEqual([]);
  expect(await s.downloadFiles([])).toEqual([]);
});

test('factory creates distinct sandboxes and invalid timeouts make no API call', async () => {
  const f = fake(); const factory = createPlatinumSandboxFactory(f.options);
  expect((await factory()).id).not.toBe((await factory()).id);
  for (const commandTimeoutMs of [0, -1, NaN, Infinity, 80_001, 1.5]) await expect(PlatinumSandbox.create({ ...f.options, commandTimeoutMs })).rejects.toThrow(RangeError);
});

test('infrastructure failures reject rather than blame the file path', async () => {
  for (const [status, code, error] of [[401, 'unauthorized', 'Unauthorized'], [500, 'internal', 'Internal error'], [404, 'sandbox_not_found', 'Sandbox not found'], [403, 'forbidden', 'Org access forbidden']] as const) {
    const f = fake();
    let fail = false;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => fail ? new Response(JSON.stringify({ code, error }), { status }) : f.options.fetch(input, init)) as typeof fetch;
    const s = await PlatinumSandbox.create({ ...f.options, fetch: fetcher });
    fail = true;
    await expect(s.downloadFiles(['/a'])).rejects.toThrow();
    await expect(s.uploadFiles([['/a', new Uint8Array()]] )).rejects.toThrow();
  }
});
