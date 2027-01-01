import { expect, test } from 'bun:test';
import { createKortixRelay } from './kortixRelay';

test('active opaque uploads over 30 seconds are not a response-header timeout', async () => {
  const bytes = new Uint8Array(32).fill(7);
  let count = 0;
  const service = createKortixRelay({
    snapshot: async () => ({ id:'sbx_synthetic',orgId:'org_synthetic',hostId:'host_synthetic',state:'running',deleted:null,lifecycle:'1.123456',runtime:'microvm' }),
    readBinding: async () => ({v:1,sandbox_id:'sbx_synthetic',agent_instance_id:'synthetic_agent',generation:'1'}),
    config: () => ({origin:'https://dev-api.kortix.com',token:'synthetic',orgs:new Set(['org_synthetic'])}),
    forward: async (_url, init) => {
      const body = init.body;
      if (!(body instanceof ReadableStream)) throw new Error('missing body');
      const received = await new Response(body).arrayBuffer();
      expect(new Uint8Array(received)).toEqual(new Uint8Array(33 * 32).fill(7));
      return new Response(new Uint8Array(received));
    },
  });
  const source = new ReadableStream<Uint8Array>({
    async pull(c) { if(count++ === 33) { c.close(); return; } await Bun.sleep(1000); c.enqueue(bytes); },
  });
  const req = new Request('http://local/internal/hosts/host_synthetic/kortix-relay/sbx_synthetic/relay', {
    method:'POST',headers:{'x-pt-relay-agent':'synthetic_agent','x-pt-relay-generation':'1'},body:source,
  });
  const response = await service.relay(req,{role:'host',hostId:'host_synthetic',orgId:'org_synthetic',apiKeyId:'synthetic_host_key'},'host_synthetic','sbx_synthetic','relay');
  expect(response.status).toBe(200); expect((await response.arrayBuffer()).byteLength).toBe(1056);
}, 40_000);
