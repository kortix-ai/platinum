// The platform rung's pure parts (guest/captcha-agent.cjs): which refusal it acts on and the platform it switches to,
// what counts as refused again after a switch, and the identity swap.
import { describe, expect, test } from 'bun:test';

const { platformSignal, refusedAgain, withIdentity, identityOf, IDENTITY_FIELDS, Agent, PLATFORM_SWITCHES } = require('./captcha-agent.cjs');

const DD = 'geo.captcha-delivery.com';
const ddPage = (t = 'bv') => ({ url: 'https://www.example.com/search', status: 403, title: 'example.com', text: '', dd: { rt: 'i', t: null, host: DD }, frame: `https://${DD}/captcha/?t=${t}&cid=x` });
const cfPage = { url: 'https://www.realty.example/', status: 403, title: 'Page blocked', text: 'This page was blocked Our security system blocked this request because your browser looks like an automated program.', dd: null };

describe('platformSignal: the refusals the platform rung acts on', () => {
  test('DataDome bans a non-Linux browser after its device check: switch to Linux', () => {
    const p = ddPage('bv');
    for (const platform of ['windows', 'mac']) {
      expect(platformSignal({ facts: p, frames: [{ url: p.frame }], sawCheck: true, platform })).toEqual({ signal: 'datadome_device_ban', want: 'linux' });
    }
  });
  test('not a ban at the first request (no device check: the exit\'s), not a CAPTCHA (t=fe), not a Linux browser', () => {
    const p = ddPage('bv');
    expect(platformSignal({ facts: p, frames: [{ url: p.frame }], sawCheck: false, platform: 'windows' })).toBeNull();
    const fe = ddPage('fe');
    expect(platformSignal({ facts: fe, frames: [{ url: fe.frame }], sawCheck: true, platform: 'windows' })).toBeNull();
    expect(platformSignal({ facts: p, frames: [{ url: p.frame }], sawCheck: true, platform: 'linux' })).toBeNull();
    // A frame not on DataDome's own host the page names.
    expect(platformSignal({ facts: p, frames: [{ url: 'https://evil.example/captcha/?t=bv' }], sawCheck: true, platform: 'windows' })).toBeNull();
  });
  test('the Cloudflare rule that refuses a Linux desktop: switch to Windows; not for another platform, not on a 200', () => {
    expect(platformSignal({ facts: cfPage, frames: [], sawCheck: false, platform: 'linux' })).toEqual({ signal: 'cloudflare_ua_block', want: 'windows' });
    expect(platformSignal({ facts: cfPage, frames: [], sawCheck: false, platform: 'windows' })).toBeNull();
    expect(platformSignal({ facts: { ...cfPage, status: 200 }, frames: [], sawCheck: false, platform: 'linux' })).toBeNull();
    expect(platformSignal({ facts: { ...cfPage, text: 'Access denied' }, frames: [], sawCheck: false, platform: 'linux' })).toBeNull();
  });
});

describe('refusedAgain: the page after a switch', () => {
  test('DataDome\'s ban or the Cloudflare block again; its slider (t=fe) is not a refusal', () => {
    const bv = ddPage('bv'), fe = ddPage('fe');
    expect(refusedAgain(bv, [{ url: bv.frame }])).toBe(true);
    expect(refusedAgain(fe, [{ url: fe.frame }])).toBe(false);
    expect(refusedAgain(cfPage, [])).toBe(true);
    expect(refusedAgain({ url: 'https://www.realty.example/', status: 200, title: 'Homes', text: 'homes', dd: null }, [])).toBe(false);
  });
});

describe('withIdentity / identityOf: the identity alone is swapped', () => {
  const win = { v: 1, platform: 'windows', userAgent: 'W', uaMetadata: { platform: 'Windows' }, navigatorPlatform: 'Win32', webgl: { renderer: 'D3D11' }, voices: [{ name: 'Microsoft David' }],
    languages: ['en-US', 'en'], timezone: 'America/New_York', screen: { width: 1536, height: 864 }, window: { width: 1536, height: 816 }, workArea: { top: 0, bottom: 48 }, hardwareConcurrency: 4 };
  const lin = { platform: 'linux', userAgent: 'L', uaMetadata: { platform: 'Linux' }, navigatorPlatform: 'Linux x86_64', webgl: { renderer: 'Mesa' } };
  test('the identity fields are the other platform\'s; the window, screen, zone and languages stay', () => {
    const next = withIdentity(win, lin);
    expect(next).toMatchObject({ platform: 'linux', userAgent: 'L', navigatorPlatform: 'Linux x86_64', webgl: { renderer: 'Mesa' } });
    // An identity field the other platform has none of is dropped, never kept from the old one.
    expect('voices' in next).toBe(false);
    expect([next.timezone, next.languages, next.screen, next.window, next.workArea, next.hardwareConcurrency]).toEqual([win.timezone, win.languages, win.screen, win.window, win.workArea, 4]);
    expect(Object.keys(identityOf(win)).sort()).toEqual([...IDENTITY_FIELDS].sort());
  });
});

describe('the rung\'s state', () => {
  test('off by default; on with a config: the platform, its alternatives and the remembered hosts', () => {
    expect(new Agent({ url: 'ws://unused' }).platformAuto).toBe(false);
    const a = new Agent({ url: 'ws://unused', platformAuto: { platform: 'windows', alt: { linux: { platform: 'linux' } }, hosts: { 'www.yelp.com': 'linux', bad: 3 } } });
    expect([a.platformAuto, a.platform, Object.keys(a.platformAlt), [...a.platformHosts]]).toEqual([true, 'windows', ['linux'], [['www.yelp.com', 'linux']]]);
    expect(PLATFORM_SWITCHES).toBe(2);
  });
});
