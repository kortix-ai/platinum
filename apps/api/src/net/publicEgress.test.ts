import { describe, expect, test } from 'bun:test';
import { EgressRefused, isBlockedIp, pinnedFetch, resolvePublic } from './publicEgress';

describe('isBlockedIp', () => {
  const blocked = [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
    '0.0.0.0', '192.0.0.170', '198.18.0.1', '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255', '999.1.1.1',
    '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd00:ec2::254', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:a9fe:a9fe::1', '::10.0.0.1',
    'not-an-ip', '1::2::3', '12345::',
  ];
  const open = ['8.8.8.8', '1.1.1.1', '172.32.0.1', '100.128.0.1', '198.20.0.1', '2606:4700:4700::1111', '2a00:1450:4001:80b::200e', '::ffff:8.8.8.8'];
  for (const ip of blocked) test(`blocks ${ip}`, () => expect(isBlockedIp(ip)).toBe(true));
  for (const ip of open) test(`allows ${ip}`, () => expect(isBlockedIp(ip)).toBe(false));
});

describe('resolvePublic / pinnedFetch', () => {
  test('one internal answer among public ones refuses the name (rebinding setups)', async () => {
    await expect(resolvePublic('s3.example.com', async () => ['8.8.8.8', '10.0.0.5'])).rejects.toBeInstanceOf(EgressRefused);
    await expect(resolvePublic('s3.example.com', async () => [])).rejects.toMatchObject({ reason: 'unresolvable' });
    expect(await resolvePublic('s3.example.com', async () => ['8.8.8.8'])).toEqual(['8.8.8.8']);
    await expect(resolvePublic('[::1]')).rejects.toMatchObject({ reason: 'blocked_address' });
    await expect(resolvePublic('169.254.169.254')).rejects.toMatchObject({ reason: 'blocked_address' });
  });

  test('refuses http, URL credentials and internal targets before any connection', async () => {
    let looked = 0;
    const lookup = async () => { looked++; return ['127.0.0.1']; };
    await expect(pinnedFetch('http://s3.example.com/', {}, lookup)).rejects.toMatchObject({ reason: 'bad_url' });
    await expect(pinnedFetch('https://a:b@s3.example.com/', {}, lookup)).rejects.toMatchObject({ reason: 'bad_url' });
    expect(looked).toBe(0);
    await expect(pinnedFetch('https://s3.example.com/', {}, lookup)).rejects.toMatchObject({ reason: 'blocked_address' });
  });

  test('checks again on every request: a name that turns internal later is refused then', async () => {
    let n = 0;
    // First answer public (the request fails to connect: TEST-NET, nothing listens),
    // the second internal: refused before dialing.
    const lookup = async () => (n++ === 0 ? ['192.0.2.1'] : ['10.0.0.1']);
    await pinnedFetch('https://s3.example.com/', { timeoutMs: 300 }, lookup).catch(() => {});
    await expect(pinnedFetch('https://s3.example.com/', {}, lookup)).rejects.toMatchObject({ reason: 'blocked_address' });
    expect(n).toBe(2);
  });
});
