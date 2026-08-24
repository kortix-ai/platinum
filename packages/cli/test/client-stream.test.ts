import { expect, test } from 'bun:test';
import { makeClient } from '../src/client';

test('raw response download is handed to the caller without buffering its body', async () => {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('first-'));
      controller.enqueue(new TextEncoder().encode('second'));
      controller.close();
    },
  });
  const client = makeClient({
    apiUrl: 'http://test',
    token: 'token',
    fetch: (async () => new Response(source, { status: 200 })) as typeof fetch,
  });

  const response = await client.getResponse('/v1/volumes/vol_1/files/download', { path: 'dataset.bin' });
  expect(response.bodyUsed).toBe(false);
  expect(await response.text()).toBe('first-second');
});

test('Blob uploads stay a raw request body instead of being JSON encoded', async () => {
  let body: unknown;
  const client = makeClient({
    apiUrl: 'http://test',
    token: 'token',
    fetch: (async (_url, init) => {
      body = init?.body;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch,
  });
  const file = new Blob(['large-file-bytes']);
  await client.put('/v1/volumes/vol_1/files', file, { path: 'dataset.bin' });
  expect(body).toBe(file);
});
