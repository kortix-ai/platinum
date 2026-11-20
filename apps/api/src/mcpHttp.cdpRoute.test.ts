// The hosted /mcp endpoint dials a browser's CDP socket through this process's own listener
// when the URL names one of this control plane's preview hosts; anything else is dialled as given.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { __resetSbxDomainForTests } from './sandboxProxy';
import { loopbackCdpRoute } from './mcpHttp';

const before = process.env.PT_SBX_DOMAIN;
beforeAll(() => { process.env.PT_SBX_DOMAIN = 'sbx.example.dev'; __resetSbxDomainForTests(); });
afterAll(() => {
  if (before === undefined) delete process.env.PT_SBX_DOMAIN; else process.env.PT_SBX_DOMAIN = before;
  __resetSbxDomainForTests();
});

test('a preview host of this control plane goes to loopback with its Host, path and token', () => {
  const url = 'wss://3000-01kabcdefghjkmnpqrstvwxyz0.eu-west.sbx.example.dev/devtools/browser/x?t=tok.sig';
  expect(loopbackCdpRoute(url, 3002)).toEqual({
    url: 'ws://127.0.0.1:3002/devtools/browser/x?t=tok.sig',
    headers: { Host: '3000-01kabcdefghjkmnpqrstvwxyz0.eu-west.sbx.example.dev' },
  });
});

test('another host, a non-socket URL or no usable port is dialled as given', () => {
  expect(loopbackCdpRoute('wss://3000-01kabcdefghjkmnpqrstvwxyz0.other.dev/?t=x', 3000)).toBeUndefined();
  expect(loopbackCdpRoute('https://3000-01kabcdefghjkmnpqrstvwxyz0.sbx.example.dev/?t=x', 3000)).toBeUndefined();
  expect(loopbackCdpRoute('not a url', 3000)).toBeUndefined();
  expect(loopbackCdpRoute('wss://3000-01kabcdefghjkmnpqrstvwxyz0.sbx.example.dev/?t=x', Number.NaN)).toBeUndefined();
});
