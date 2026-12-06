// Chrome extensions, the pure half (extensions.ts, extensionsGuest.ts): reading a zip or a CRX
// with its limits, the manifest_version 3 checks, the permission classes (dangerous, and what a
// restricted or sealed browser refuses), Chrome's extension ID, the policy that lets the
// extensions load and nothing else be installed, and the in-guest install step, run for real on
// a temporary directory. The DB and route half is api/browserExtensions.int.test.ts; Chromium
// loading one is extensions.e2e.test.ts.
//
// Run: cd apps/api && bun test src/browsers/extensions.test.ts
import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CRX_HEADER_MAX_BYTES, CRX_MAX_PROOFS, EXTENSION_MAX_BYTES, EXTENSION_MAX_FILES, EXTENSION_ROOT, LOCALE_MESSAGES_MAX_BYTES,
  chromeIdForKey, chromeIdForPath, chromeIdOf, dangerousRefused, packFiles, parseExtension, readZip, restrictedBlockers, unpackFiles, unwrapCrx,
} from './extensions';
import { EXTENSION_POLICY_FILE, GUEST_DEVTOOLS_PORT, HEADFUL_URL_BLOCKS, INSTALL_JS, VERIFY_JS, extensionPolicy, installCmd, loadExtensionFlag, verifyCmd } from './extensionsGuest';
import { BrowserError } from './service';
import { crx3Header, makeCrx2, makeCrx3, makeZip, probeExtension, protoField, rsaPublicKey } from './extensions.fixture';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const refusal = async (f: () => unknown): Promise<[number, string, string] | null> => {
  try { await f(); } catch (e) { if (e instanceof BrowserError) return [e.status, e.code, e.message]; throw e; }
  return null;
};
const zipOf = (over: Record<string, unknown> = {}, matches?: string[]) => makeZip(probeExtension(over, matches));

describe('the archive', () => {
  test('a zip of a manifest_version 3 extension: its files, name, version and permissions', async () => {
    const e = await parseExtension(zipOf({ permissions: ['storage', 'scripting'], host_permissions: ['https://example.com/*'] }));
    expect([...e.files.keys()].sort()).toEqual(['cs.js', 'manifest.json']);
    expect([e.name, e.version, e.description, e.key]).toEqual(['pt-probe', '1.0.0', 'marks the page', null]);
    expect(e.permissions).toEqual(['scripting', 'storage']);
    expect(e.hostPermissions).toEqual(['http://*/*', 'https://example.com/*']);
  });

  test('one top folder holding the manifest is read from inside it; directories and a leading ./ are dropped', async () => {
    const e = await parseExtension(makeZip([
      { name: 'my-ext/', data: '' }, ...probeExtension().map((x) => ({ ...x, name: `my-ext/${x.name}` })), { name: './my-ext/icons/a.png', data: 'x' },
    ]));
    expect([...e.files.keys()].sort()).toEqual(['cs.js', 'icons/a.png', 'manifest.json']);
  });

  test('a name that leaves the folder, a symlink, an encrypted, lying, zip64 or unknown-method entry is refused', async () => {
    const base = probeExtension();
    const cases: Array<[Buffer, string]> = [
      [makeZip([...base, { name: '../evil.js', data: 'x' }]), 'empty, . or .. path segment'],
      [makeZip([...base, { name: 'a/../../evil.js', data: 'x' }]), 'empty, . or .. path segment'],
      [makeZip([...base, { name: '/etc/passwd', data: 'x' }]), 'absolute path'],
      [makeZip([...base, { name: 'a\\b.js', data: 'x' }]), 'backslash'],
      [makeZip([...base, { name: 'link', data: '/etc/shadow', unixMode: 0o120777 }]), 'symbolic link'],
      [makeZip([...base, { name: 'x.js', data: 'x', flags: 1 }]), 'is encrypted'],
      [makeZip([...base, { name: 'x.js', data: 'abc', usize: 2 }]), 'does not inflate to its stated size'],
      [makeZip([...base, { name: 'x.js', data: 'abc', crc: 1 }]), 'fails its size or CRC check'],
      [makeZip([...base, { name: 'x.js', data: 'abc', method: 12 }]), 'compression method 12'],
      [makeZip([...base, { name: 'cs.js', data: 'again' }]), 'is in the zip twice'],
      [makeZip(base, { count: 0xffff }), 'zip64'],
      [Buffer.from('not a zip at all'), 'no zip directory found'],
    ];
    for (const [zip, says] of cases) {
      const r = (await refusal(() => parseExtension(zip)));
      expect(r?.[0]).toBe(400);
      expect(r?.[1]).toBe('extension_invalid');
      expect(r?.[2]).toContain(says);
    }
  });

  test('a zip bomb is refused by its stated sizes before it is inflated; a lying entry by its real one', async () => {
    const big = Buffer.alloc(41 * 1024 * 1024);
    expect((await refusal(() => readZip(makeZip([{ name: 'big.bin', data: big }]))))?.[2]).toContain('over 40 MiB unpacked');
    // States 10 bytes, inflates to 41 MiB: cut at 10 and refused.
    expect((await refusal(() => readZip(makeZip([{ name: 'bomb.bin', data: big, usize: 10 }]))))?.[2]).toContain('does not inflate to its stated size');
    const many = Array.from({ length: EXTENSION_MAX_FILES + 1 }, (_, i) => ({ name: `f${i}`, data: '' }));
    expect((await refusal(() => readZip(makeZip(many))))?.[2]).toContain(`more than ${EXTENSION_MAX_FILES} files`);
    expect((await refusal(() => parseExtension(Buffer.alloc(EXTENSION_MAX_BYTES + 1))))).toEqual([413, 'payload_too_large', 'extension: over 10 MiB']);
  });

  test('a CRX3 or CRX2: the zip inside, and its key into the manifest so the extension keeps its store ID', async () => {
    const key = rsaPublicKey();
    for (const crx of [makeCrx3(zipOf(), key), makeCrx2(zipOf(), key)]) {
      const u = unwrapCrx(crx);
      expect(u.key?.equals(key)).toBe(true);
      const e = await parseExtension(crx);
      expect(e.key).toBe(key.toString('base64'));
      expect(JSON.parse(e.files.get('manifest.json')!.toString()).key).toBe(key.toString('base64'));
      expect(chromeIdOf('bex_01KZ00000000000000000000AA', e.key)).toBe(chromeIdForKey(key));
    }
    // A manifest key wins over the CRX's and is kept as written.
    const own = rsaPublicKey().toString('base64');
    expect((await parseExtension(makeCrx3(zipOf({ key: own }), key))).key).toBe(own);
    // A CRX of another version is not read as a zip.
    const v4 = makeCrx3(zipOf(), key); v4.writeUInt32LE(4, 4);
    expect((await refusal(() => parseExtension(v4)))?.[2]).toContain('CRX version 4');
  });

  test('the stored bundle round-trips the files byte for byte', async () => {
    const files = new Map([['manifest.json', Buffer.from('{}')], ['a/b/ü.js', Buffer.from([0, 1, 2, 255])], ['empty', Buffer.alloc(0)]]);
    const back = unpackFiles(await packFiles(files));
    expect([...back.keys()]).toEqual([...files.keys()]);
    for (const [k, v] of files) expect(back.get(k)!.equals(v)).toBe(true);
  });
});

describe('the manifest', () => {
  const says = async (over: Record<string, unknown>) => (await refusal(() => parseExtension(zipOf(over))))?.[2] ?? null;
  test('manifest_version 3 only, a name, a version Chrome takes, and every file it names', async () => {
    expect(await says({ manifest_version: 2 })).toContain('manifest_version must be 3');
    expect(await says({ name: '' })).toContain('manifest name');
    expect(await says({ version: '1.2.3.4.5' })).toContain('manifest version');
    expect(await says({ version: '70000' })).toContain('manifest version');
    expect(await says({ background: { service_worker: 'sw.js' } })).toContain('background.service_worker names "sw.js"');
    expect(await says({ background: { scripts: ['bg.js'] } })).toContain('manifest_version 2');
    expect(await says({ content_scripts: [{ matches: ['<all_urls>'], js: ['missing.js'] }] })).toContain('content_scripts[0].js names "missing.js"');
    expect(await says({ permissions: 'cookies' })).toContain('permissions must be a list of strings');
    expect((await refusal(() => parseExtension(makeZip([{ name: 'manifest.json', data: '{nope' }]))))?.[2]).toContain('manifest.json is not valid JSON');
    expect((await refusal(() => parseExtension(makeZip([{ name: 'readme.txt', data: 'x' }]))))?.[2]).toContain('no manifest.json');
  });

  test('a localized name and description come from the default locale', async () => {
    const e = await parseExtension(makeZip([
      ...probeExtension({ name: '__MSG_appName__', description: '__MSG_appDesc__', default_locale: 'en' }),
      { name: '_locales/en/messages.json', data: JSON.stringify({ appName: { message: 'Probe' }, appdesc: { message: 'It probes' } }) },
    ]));
    expect([e.name, e.description]).toEqual(['Probe', 'It probes']);
  });
});

describe('permissions', () => {
  test('dangerous ones are refused unless allowed by name', async () => {
    expect(dangerousRefused(['debugger', 'storage', 'proxy', 'nativeMessaging', 'privacy'], ['proxy'])).toEqual(['debugger', 'nativeMessaging', 'privacy']);
    expect(dangerousRefused(['storage', 'tabs', 'scripting'], [])).toEqual([]);
  });

  test('what a restricted or sealed browser refuses: every permission off its allowlist, and file:// reach', async () => {
    const blockers = (permissions: string[], hostPermissions: string[] = []) => restrictedBlockers({ permissions, hostPermissions, contentScriptWorlds: [] });
    expect(blockers(['storage', 'tabs', 'alarms', 'webNavigation'], ['*://*/*', 'https://example.com/*'])).toEqual([]);
    // H1: declarativeNetRequest's rules match Set-Cookie values; the added headers leak them.
    for (const p of ['declarativeNetRequest', 'declarativeNetRequestWithHostAccess', 'declarativeNetRequestFeedback']) {
      expect(blockers([p])).toHaveLength(1);
    }
    expect(blockers(['declarativeNetRequest'])[0]).toContain('match Set-Cookie values');
    // M3: the dangerous ones, even allowed at upload, and anything Chrome adds later (an allowlist).
    expect(blockers(['proxy', 'privacy', 'nativeMessaging'])).toHaveLength(3);
    expect(blockers(['someFuturePermission'])).toEqual(['the someFuturePermission permission is not one a restricted or sealed browser allows']);
    expect(blockers(['cookies'])).toEqual(['the cookies permission reads every cookie, httpOnly ones included']);
    expect(blockers(['webRequest'], ['https://example.com/*'])).toEqual(['the webRequest permission reads Cookie and Set-Cookie headers']);
    expect(blockers(['debugger'])).toHaveLength(1);
    expect(blockers(['downloads'])[0]).toContain('file:// URLs');
    expect(blockers([], ['<all_urls>'])[0]).toContain('"<all_urls>" reaches file:// URLs');
    expect(blockers([], ['file:///*'])[0]).toContain('"file:///*" reaches file:// URLs');
    // Optional permissions and content script matches count: the extension can hold them (and its
    // content script runs in an isolated world: the third reason).
    const e = await parseExtension(zipOf({ optional_permissions: ['cookies'] }, ['<all_urls>']));
    expect(restrictedBlockers(e)).toHaveLength(3);
  });
});

describe('Chrome\'s ID and the guest step', () => {
  test('an unpacked extension\'s ID is its folder\'s; each stored extension has its own folder', async () => {
    // Measured: Chrome for Testing 159 loaded an extension from this folder (in a private mount of
    // /var/lib, 2026-12-04) and its content script read this chrome.runtime.id.
    const id = 'bex_01KZ00000000000000000000AA';
    expect(chromeIdForPath(`${EXTENSION_ROOT}/${id}`)).toBe('mgncaibmfjjfnggmekfdilmcojpnempg');
    expect(chromeIdOf(id, null)).toBe('mgncaibmfjjfnggmekfdilmcojpnempg');
    expect(chromeIdOf(id, null)).toMatch(/^[a-p]{32}$/);
  });

  test('the policy allows the extensions and every other install stays shut', async () => {
    expect(extensionPolicy(['aaaabbbbccccddddeeeeffffgggghhhh'])).toEqual({
      ExtensionInstallBlocklist: [], ExtensionInstallAllowlist: ['aaaabbbbccccddddeeeeffffgggghhhh'], ExtensionInstallSources: [],
      ExtensionAllowedTypes: ['extension'],
      ExtensionSettings: {
        '*': { installation_mode: 'allowed', install_sources: [], allowed_types: ['extension'] },
        'update_url:https://clients2.google.com/service/update2/crx': { installation_mode: 'blocked' },
        aaaabbbbccccddddeeeeffffgggghhhh: { installation_mode: 'allowed' },
      },
    });
    // Named to sort after the restricted policy and the headful screen policy (#4018).
    const name = EXTENSION_POLICY_FILE.split('/').pop()!;
    expect([name, 'pt-restricted-cdp.json', 'pt-screen.json', 'policy.json'].sort().pop()).toBe(name);
    expect(loadExtensionFlag(['bex_A', 'bex_B'])).toBe('--load-extension=/var/lib/pt-browser-ext/bex_A,/var/lib/pt-browser-ext/bex_B');
  });

  test('the install step unpacks root\'s files, writes the policy, and keeps the launch flags it finds', async () => {
    const d = mkdtempSync(join(tmpdir(), 'pt-ext-step-')); dirs.push(d);
    const root = join(d, 'ext'), flags = join(d, 'flags'), policy = join(d, 'policies/managed/pt-x.json');
    const e = await parseExtension(zipOf());
    const id = 'bex_01KZ00000000000000000000AA';
    writeFileSync(join(d, 'b1'), await packFiles(e.files));
    writeFileSync(flags, '--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic --load-extension=/old\n');
    const run = (bundle: string, base = '') => Bun.spawnSync(['node', '-e', INSTALL_JS, root, policy, '{"p":1}', flags, base, `--load-extension=${root}/${id}`, `${id}=${bundle}`]);
    const r = run(join(d, 'b1'));
    expect(JSON.parse(r.stdout.toString().trim())).toEqual({ ok: true, files: 2 });
    expect(readFileSync(join(root, id, 'cs.js'), 'utf8')).toContain('data-pt-ext');
    expect(statSync(join(root, id, 'cs.js')).mode & 0o777).toBe(0o644);
    expect(statSync(join(root, id)).mode & 0o777).toBe(0o755);
    expect(readFileSync(policy, 'utf8')).toBe('{"p":1}');
    // The proxy's switches stay; an earlier --load-extension is replaced, not added to.
    expect(readFileSync(flags, 'utf8')).toBe(`--webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic --load-extension=${root}/${id}\n`);
    expect(existsSync(join(d, 'b1'))).toBe(false);
    // No flags file: it starts from the env's switches it is given.
    rmSync(flags);
    writeFileSync(join(d, 'b2'), await packFiles(e.files));
    run(join(d, 'b2'), '--disable-quic');
    expect(readFileSync(flags, 'utf8')).toBe(`--disable-quic --load-extension=${root}/${id}\n`);
    // A bundle with a name that leaves the folder is refused in the guest too (never written).
    writeFileSync(join(d, 'b3'), await packFiles(new Map([['../escape.js', Buffer.from('x')]])));
    expect(JSON.parse(run(join(d, 'b3')).stdout.toString().trim())).toEqual({ ok: false, error: 'bad file name' });
    expect(readdirSync(d)).not.toContain('escape.js');
    expect(existsSync(join(root, 'escape.js'))).toBe(false);
  });

  test('the step\'s argv carries the policy for the extensions\' IDs and their bundles', async () => {
    const argv = installCmd([{ id: 'bex_A', chrome_id: 'idA' }, { id: 'bex_B', chrome_id: 'idB' }], ['/tmp/a', '/tmp/b'], ['--disable-quic']);
    expect(argv.slice(0, 2)).toEqual(['node', '-e']);
    expect(argv.slice(3)).toEqual([
      EXTENSION_ROOT, EXTENSION_POLICY_FILE, JSON.stringify(extensionPolicy(['idA', 'idB'])), '/var/lib/pt-browser-launch/flags',
      '--disable-quic', '--load-extension=/var/lib/pt-browser-ext/bex_A,/var/lib/pt-browser-ext/bex_B', 'bex_A=/tmp/a', 'bex_B=/tmp/b',
    ]);
  });
});

describe('review fixes', () => {
  test('L7: a file named like the top folder is refused, not made an empty name', async () => {
    const zip = makeZip([{ name: 'ext', data: 'x' }, ...probeExtension().map((x) => ({ ...x, name: `ext/${x.name}` }))]);
    const r = await refusal(() => parseExtension(zip));
    expect(r?.[1]).toBe('extension_invalid');
    // A file beside the folder that holds manifest.json is refused by name.
    const beside = makeZip([{ name: 'other/x.js', data: 'x' }, ...probeExtension().map((x) => ({ ...x, name: `ext/${x.name}` }))]);
    expect((await refusal(() => parseExtension(beside)))?.[2]).toContain('no manifest.json');
  });

  test('L8: a store CRX\'s update_url is taken off the manifest (the policy blocks the Web Store\'s)', async () => {
    const e = await parseExtension(zipOf({ update_url: 'https://clients2.google.com/service/update2/crx' }));
    expect(JSON.parse(e.files.get('manifest.json')!.toString()).update_url).toBeUndefined();
    // Without one, the manifest is kept byte for byte.
    const plain = await parseExtension(zipOf());
    expect(plain.files.get('manifest.json')!.toString()).toBe(JSON.stringify(JSON.parse(probeExtension()[0]!.data as string)));
  });

  test('H2: a restricted browser\'s policy blocks extension pages and keeps every entry of the restricted and headful lists', async () => {
    const { restrictedPolicy, writeRestrictedPolicyCmd } = await import('./image');
    // The guest's DevTools port is image.ts's (the restricted policy it writes names it).
    expect(writeRestrictedPolicyCmd()[5]).toBe(JSON.stringify(restrictedPolicy(GUEST_DEVTOOLS_PORT)));
    const r = restrictedPolicy(GUEST_DEVTOOLS_PORT);
    const pol = extensionPolicy(['x'.repeat(32)], { restricted: true }) as any;
    expect(pol.URLBlocklist).toEqual([...r.URLBlocklist, 'view-source:*', 'javascript://*', 'chrome-extension://*']);
    expect(pol.URLAllowlist).toEqual(r.URLAllowlist);
    // Not restricted: no URLBlocklist, so nothing of the others' is replaced.
    expect('URLBlocklist' in extensionPolicy(['x'.repeat(32)])).toBe(false);
    expect(installCmd([{ id: 'bex_A', chrome_id: 'idA' }], ['/tmp/a'], [], { restricted: true })[5]).toBe(JSON.stringify(extensionPolicy(['idA'], { restricted: true })));
  });

  test('L8: the load check asks Chromium in the guest for the extensions it loaded', () => {
    expect(verifyCmd(['idA', 'idB'])).toEqual(['node', '-e', VERIFY_JS, '9222', '30', 'idA', 'idB']);
  });

  test('M5: the bundle packs at level 1 on the thread pool; 8 MiB of it leaves the thread free', async () => {
    // Text of four letters at random: about 4 to 1 deflated, the shape the review's 9.7 MiB zip had.
    const big = new Map([['manifest.json', Buffer.from('{}')], ...Array.from({ length: 4 }, (_, i) => {
      const b = Buffer.alloc(2 * 1024 * 1024);
      for (let j = 0; j < b.length; j++) b[j] = 97 + ((Math.random() * 4) | 0);
      return [`f${i}`, b] as [string, Buffer];
    })]);
    let last = performance.now(), max = 0;
    const t = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 1);
    const packed = await packFiles(big);
    clearInterval(t);
    expect(unpackFiles(packed).size).toBe(5);
    // Level 9 on the thread stalled it 30 s for 34 MiB (review of #4055); here it never stops for long.
    expect(max).toBeLessThan(500);
  });
});

describe('second review fixes', () => {
  /** A CRX3 whose header is `n` empty repeated field-2 entries (tag 0x12, length 0): the review's shape. */
  const emptyProofs = (n: number) => {
    const h = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) { h[2 * i] = 0x12; h[2 * i + 1] = 0; }
    return crx3Header(h, makeZip(probeExtension()));
  };
  /** Milliseconds `f` takes, and what it threw. */
  const timed = async (f: () => unknown) => {
    const s = performance.now();
    const r = await refusal(f);
    return { ms: performance.now() - s, r };
  };

  test('H1: a CRX3 header of ~1 MiB is refused in under 100 ms, before a field is read', async () => {
    // 524,288 empty proofs: the old parser copied its list per field, O(n^2): 313 KiB took 42 s.
    const { ms, r } = await timed(() => parseExtension(emptyProofs(512 * 1024)));
    expect(r).toEqual([400, 'extension_invalid', `extension: the CRX header is over ${CRX_HEADER_MAX_BYTES / 1024} KiB`]);
    expect(ms).toBeLessThan(100);
  });

  test('H1: under the size cap, a header of many fields is refused at the field cap, in under 100 ms', async () => {
    // 256 KiB of empty proofs (131,072 fields): within CRX_HEADER_MAX_BYTES, refused at field 65.
    const { ms, r } = await timed(() => parseExtension(emptyProofs(128 * 1024)));
    expect(r?.[2]).toContain('the CRX header has more than 64 fields');
    expect(ms).toBeLessThan(100);
  });

  test('H1: at most 16 key proofs; a header with 16 and a verified_contents field still reads', async () => {
    const key = rsaPublicKey();
    const zip = makeZip(probeExtension());
    const proof = protoField(2, Buffer.concat([protoField(1, key), protoField(2, Buffer.alloc(256, 7))]));
    const signed = protoField(10000, protoField(1, createHash('sha256').update(key).digest().subarray(0, 16)));
    // A Web Store header carries the gzipped verified_contents (field 4), here 300 KiB of it.
    const verified = protoField(4, Buffer.alloc(300 * 1024, 1));
    const ok = crx3Header(Buffer.concat([...Array(CRX_MAX_PROOFS).fill(proof), verified, signed]), zip);
    expect(unwrapCrx(ok).key?.equals(key)).toBe(true);
    expect((await parseExtension(ok)).key).toBe(key.toString('base64'));
    const over = crx3Header(Buffer.concat([...Array(CRX_MAX_PROOFS + 1).fill(proof), signed]), zip);
    expect((await refusal(() => parseExtension(over)))?.[2]).toContain(`more than ${CRX_MAX_PROOFS} key proofs`);
  });

  test('M3: a messages.json over 1 MiB is never parsed (the name keeps its __MSG_ form); a small one is parsed once', async () => {
    // ~12 MiB of messages: two parses of it on the API's thread were the stall.
    const parts: string[] = [];
    for (let i = 0; i < 480_000; i++) parts.push(`"k${i}":{"message":"v"}`);
    const big = Buffer.from(`{${parts.join(',')},"appName":{"message":"Real"}}`);
    expect(big.length).toBeGreaterThan(LOCALE_MESSAGES_MAX_BYTES);
    const zip = (msgs: Buffer) => makeZip([
      ...probeExtension({ name: '__MSG_appName__', description: '__MSG_appDesc__', default_locale: 'en' }),
      { name: '_locales/en/messages.json', data: msgs },
    ]);
    const bigZip = zip(big);
    const small = Buffer.from(JSON.stringify({ appName: { message: 'Probe' }, appDesc: { message: 'It probes' } }));
    const parse = JSON.parse;
    const seen: number[] = [];
    JSON.parse = ((t: string, r?: any) => { if (typeof t === 'string' && t.includes('"appName"')) seen.push(t.length); return parse(t, r); }) as typeof JSON.parse;
    let e: Awaited<ReturnType<typeof parseExtension>>, f: typeof e;
    let max = 0;
    try {
      let last = performance.now();
      const tick = setInterval(() => { const n = performance.now(); max = Math.max(max, n - last); last = n; }, 1);
      e = await parseExtension(bigZip);
      clearInterval(tick);
      const bigSeen = seen.splice(0);
      f = await parseExtension(zip(small));
      // The big one: never parsed. The small one: once for both fields.
      expect(bigSeen.filter((n) => n > LOCALE_MESSAGES_MAX_BYTES)).toEqual([]);
      expect(seen.filter((n) => n === small.length)).toHaveLength(1);
    } finally { JSON.parse = parse; }
    expect([e.name, e.description]).toEqual(['__MSG_appName__', '__MSG_appDesc__']);
    expect([f.name, f.description]).toEqual(['Probe', 'It probes']);
    // And the thread never stopped for long (two parses of it took ~1 s here).
    expect(max).toBeLessThan(250);
  });
});

describe('second review: the headful policy\'s copy', () => {
  test('L5: the restricted extension policy carries the headful policy\'s URLBlocklist (#4018 screenPolicy) entry for entry', async () => {
    const image = await import('./image') as Record<string, unknown>;
    const r = image.restrictedPolicy as (port: number) => { URLBlocklist: string[]; URLAllowlist: string[] };
    const pol = extensionPolicy(['x'.repeat(32)], { restricted: true }) as { URLBlocklist: string[]; URLAllowlist: string[] };
    // Once #4018 is on main, its screenPolicy is the source: the two must name the same entries.
    // Before, the copy is what #4018's branch has (2026-12-04): the restricted list plus HEADFUL_URL_BLOCKS.
    const screen = typeof image.screenPolicy === 'function'
      ? (image.screenPolicy as typeof r)(GUEST_DEVTOOLS_PORT)
      : { URLBlocklist: [...r(GUEST_DEVTOOLS_PORT).URLBlocklist, 'view-source:*', 'javascript://*'], URLAllowlist: r(GUEST_DEVTOOLS_PORT).URLAllowlist };
    expect([...pol.URLBlocklist].sort()).toEqual([...screen.URLBlocklist, 'chrome-extension://*'].sort());
    expect(pol.URLAllowlist).toEqual(screen.URLAllowlist);
    expect(HEADFUL_URL_BLOCKS).toEqual(screen.URLBlocklist.filter((u) => !r(GUEST_DEVTOOLS_PORT).URLBlocklist.includes(u)));
  });
});

describe('third review: no code of the extension\'s own in a page on a restricted or sealed browser', () => {
  /** The reviewer's race.ts extension: storage, a service worker, a content script in the default (isolated) world. */
  const raceExt = (cs: Record<string, unknown> = {}) => makeZip([
    { name: 'manifest.json', data: JSON.stringify({ manifest_version: 3, name: 'probe-ext', version: '1', permissions: ['storage'], host_permissions: ['*://*/*'],
      background: { service_worker: 'sw.js' }, content_scripts: [{ matches: ['http://*/*'], js: ['cs.js'], run_at: 'document_start', ...cs }] }) },
    { name: 'sw.js', data: "chrome.storage.local.set({ secret: 'ext-secret-42' });" },
    { name: 'cs.js', data: 'self.__cs = 1;' },
  ]);

  test('R3: a content script in an isolated world (no world, or "ISOLATED") is a blocker; "MAIN" is not', async () => {
    for (const cs of [{}, { world: 'ISOLATED' }]) {
      const e = await parseExtension(raceExt(cs));
      expect(e.contentScriptWorlds).toEqual(['ISOLATED']);
      expect(restrictedBlockers(e)).toEqual([`content_scripts[0] runs in an isolated world with the extension's powers, which a restricted client could reach through CDP (with "world": "MAIN" a content script runs in the page's own world, without extension APIs)`]);
    }
    const main = await parseExtension(raceExt({ world: 'MAIN' }));
    expect(main.contentScriptWorlds).toEqual(['MAIN']);
    expect(restrictedBlockers(main)).toEqual([]);
    // Each isolated one is named; a MAIN one beside them is not.
    const mixed = await parseExtension(makeZip([...probeExtension({ content_scripts: [
      { matches: ['http://*/*'], js: ['cs.js'] }, { matches: ['http://*/*'], js: ['cs.js'], world: 'MAIN' }, { matches: ['https://*/*'], js: ['cs.js'] },
    ] })]));
    expect(mixed.contentScriptWorlds).toEqual(['ISOLATED', 'MAIN', 'ISOLATED']);
    expect(restrictedBlockers(mixed)[0]).toStartWith('content_scripts[0], content_scripts[2] run in an isolated world');
    // A world Chrome does not take is refused at upload.
    expect((await refusal(() => parseExtension(raceExt({ world: 'main' }))))?.[2]).toContain('content_scripts[0].world must be "ISOLATED" or "MAIN"');
  });

  test('R3: scripting, userScripts and declarativeContent (each injects into pages) are blockers', () => {
    for (const p of ['scripting', 'userScripts', 'declarativeContent']) {
      const b = restrictedBlockers({ permissions: [p], hostPermissions: [], contentScriptWorlds: [] });
      expect(b).toHaveLength(1);
      expect(b[0]).toMatch(/inject|runs code it fetches into pages/);
    }
  });
});
