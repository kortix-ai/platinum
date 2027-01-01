// The residential bytes saver's ad and tracker sub-flag (adHosts.ts, proxy.ts adHostsCmd): what the
// list may hold, and that the guest step writes it into a hosts file once, keeping the file's own lines.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { AD_HOSTS, AD_HOSTS_MARK, adHostsLines } from './adHosts';
import { adHostsCmd } from './proxy';

const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

test('every entry is one lowercase hostname, listed once, in a small list', () => {
  for (const h of AD_HOSTS) expect(h).toMatch(HOSTNAME);
  expect(new Set(AD_HOSTS).size).toBe(AD_HOSTS.length);
  expect(AD_HOSTS.length).toBeGreaterThan(100);
  expect(AD_HOSTS.length).toBeLessThanOrEqual(400);
});

// Hosts a page cannot work without, or a person opens as a page: blocking one breaks a sign-in, a
// checkout, a bot challenge or the site itself. None may be on the list, nor any name below these.
const NEVER = [
  'www.google.com', 'accounts.google.com', 'apis.google.com', 'analytics.google.com', 'ads.google.com',
  'www.googletagmanager.com', 'imasdk.googleapis.com', 'connect.facebook.net', 'platform.twitter.com',
  'cdn.optimizely.com', 'assets.adobedtm.com', 'static.licdn.com', 'www.linkedin.com',
  'www.amazon.com', 'm.media-amazon.com', 'images-na.ssl-images-amazon.com',
];
const NEVER_UNDER = [
  // Bot challenges, captchas, fraud and device checks.
  'recaptcha.net', 'hcaptcha.com', 'challenges.cloudflare.com', 'arkoselabs.com', 'funcaptcha.com',
  'datadome.co', 'px-cloud.net', 'perimeterx.net', 'online-metrix.net', 'kasada.io', 'sift.com',
  'forter.com', 'riskified.com', 'fingerprint.com', 'fpjs.io', 'akamaihd.net',
  // Content and payment origins.
  'gstatic.com', 'googleapis.com', 'googleusercontent.com', 'ytimg.com', 'youtube.com',
  'licdn.com', 'stripe.com', 'paypal.com', 'cloudflare.com', 'amazon.com', 'cdn-apple.com',
];
test('no entry is a host a page needs or a person opens', () => {
  for (const h of AD_HOSTS) {
    expect(NEVER).not.toContain(h);
    for (const d of NEVER_UNDER) expect(h === d || h.endsWith(`.${d}`)).toBe(false);
  }
});

test('each host gets an IPv4 and an IPv6 address that never leave the guest, every line marked', () => {
  const lines = adHostsLines(['ads.example.com']);
  expect(lines).toEqual([`0.0.0.0 ads.example.com ${AD_HOSTS_MARK}`, `:: ads.example.com ${AD_HOSTS_MARK}`]);
  expect(adHostsLines()).toHaveLength(AD_HOSTS.length * 2);
});

test("the guest step writes the block once, keeps the file's own lines, and a second run replaces it", () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-ads-'));
  const hosts = join(dir, 'hosts');
  const own = '127.0.0.1   localhost\n::1         localhost ip6-localhost\n127.0.1.1 aec-sandbox\n';
  try {
    writeFileSync(hosts, own);
    const run = (lines: string[]) => spawnSync('sh', ['-c', adHostsCmd(lines, hosts)], { encoding: 'utf8' });
    let r = run(adHostsLines());
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(String(AD_HOSTS.length * 2));
    let body = readFileSync(hosts, 'utf8');
    expect(body.startsWith(own)).toBe(true);
    expect(body).toContain(`0.0.0.0 pagead2.googlesyndication.com ${AD_HOSTS_MARK}\n`);
    // Again, with a shorter list: one block, the new one.
    r = run(adHostsLines(['ads.example.com']));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('2');
    body = readFileSync(hosts, 'utf8');
    expect(body).toBe(`${own}0.0.0.0 ads.example.com ${AD_HOSTS_MARK}\n:: ads.example.com ${AD_HOSTS_MARK}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('nothing in the block is expanded by the shell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-ads-'));
  const hosts = join(dir, 'hosts');
  try {
    writeFileSync(hosts, '');
    const odd = [`0.0.0.0 $(touch ${join(dir, 'ran')}) ${AD_HOSTS_MARK}`];
    expect(spawnSync('sh', ['-c', adHostsCmd(odd, hosts)]).status).toBe(0);
    expect(readFileSync(hosts, 'utf8')).toBe(`${odd[0]}\n`);
    expect(spawnSync('test', ['-e', join(dir, 'ran')]).status).toBe(1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
