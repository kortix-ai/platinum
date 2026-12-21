// A live image's profile (browsers/liveImage.ts, image.ts LIVE_SH): the Chromium in the image made
// its profile in the template's builder, so whatever the profile holds at the capture is every
// clone's. Run by the supervisor with one of:
//
//   close <port>   every page of that Chromium closed (the builder, before the capture: the image
//                  holds no tab, and a clone's first tab is made after its restore).
//   clean <port>   that Chromium's cookies and HTTP cache cleared over CDP (the builder, before the
//                  capture; its startup requests left both). When cookies were deleted it waits for
//                  the cookie store to write the deletes (about every 30 s) before it exits: the
//                  supervisor kills the network service next, which would lose unwritten ones.
//   audit <dir>    exits 1, naming each, when the profile holds what must never be shared between
//                  clones: a UMA client id (client_id2: the image's Chromium runs without
//                  --metrics-recording-only, so it makes none), browser sign-in on (the managed
//                  policy turns it off, so no Dice header carries the device id to Google), a
//                  GCM check-in (device credentials), or network state: a cookie, an HTTP cache
//                  entry, a NEL policy or a Reporting endpoint. The supervisor then restores every
//                  clone of the image with a fresh Chromium and profile.
//   scrub <dir>    the profile's identifiers removed before a Chromium starts on it after the
//                  restore (a restart): the UMA client id and entropy sources (Local State), the
//                  enterprise profile GUID and the sign-in device id (Preferences), and the GCM
//                  store. Chromium makes new ones at its start, so a restarted Chromium shares none
//                  of the image's. A running Chromium keeps the ones it read at its start (in its
//                  memory) and writes them back: they are not scrubbed under it.
//   reseed         at a restore granted any CPU (image.ts LIVE_RESEED), once the host has reseeded
//                  the guest's kernel pool: in every Chromium process, each page of an anonymous
//                  wipe-on-fork mapping that holds BoringSSL's fork-detection flag set to 0, as a
//                  fork leaves it. Read from the processes as they are now, never from a record, so
//                  a flag set up or set again at any time before is found. BoringSSL then counts a
//                  fork at the process's next draw, and every thread's generator draws a new seed
//                  from the kernel before it gives out another byte. Exits 1, naming why, when the
//                  browser process had no flag to set, or any process the restore keeps or its
//                  mappings could not be read or written for a reason other than the process being
//                  gone: the supervisor then starts a fresh Chromium. The renderers and the network
//                  service, which the restore kills after the clock wait, are set too, as far as they
//                  can be: until then the network service would send the image's TLS randoms.
//   flags          the pages reseed would set (JSON, on stdout), for tests and diagnosis.
//
// The supervisor runs audit and scrub as the browser user, which owns the profile; reseed as root,
// which may read and write Chromium's memory (/proc/<pid>/mem).

'use strict';
const fs = require('fs'), path = require('path');

/** Each identifier by the file it lives in, as a key path. */
const LOCAL_STATE = [
  ['user_experience_metrics', 'client_id2'], ['user_experience_metrics', 'client_id_timestamp'],
  ['user_experience_metrics', 'limited_entropy_randomization_source'], ['user_experience_metrics', 'low_entropy_source3'],
  ['user_experience_metrics', 'pseudo_low_entropy_source'],
];
const PREFERENCES = [['enterprise_profile_guid'], ['google', 'services', 'signin_scoped_device_id']];
const GCM_STORE = 'GCM Store';
/** The GCM store's only part a fresh profile has: the push key store, empty until a site subscribes. */
const GCM_FRESH = new Set(['Encryption']);

const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
/** Network state, by where Chromium keeps it (the profile's Default directory or its Network one). */
const NETWORK_TABLES = [['Cookies', 'cookies', 'cookie'], ['Reporting and NEL', 'nel_policies', 'NEL policy'],
  ['Reporting and NEL', 'reporting_endpoints', 'Reporting endpoint']];

/**
 * The rows of one table of an SQLite file, read from the file itself (no SQLite in node here): its
 * b-tree walked from the root page sqlite_master names. 0 for no file or no such table, -1 for a
 * file that is not SQLite or does not parse (counted as state by the audit).
 */
function sqliteRows(file, table) {
  let b;
  try { b = fs.readFileSync(file); } catch { return 0; }
  try {
    if (b.length < 100 || b.toString('latin1', 0, 15) !== 'SQLite format 3') return -1;
    let ps = b.readUInt16BE(16);
    if (ps === 1) ps = 65536;
    const varint = (o) => {
      let v = 0;
      for (let i = 0; i < 9; i++) {
        const x = b[o + i];
        if (i === 8) return [v * 256 + x, o + 9];
        v = v * 128 + (x & 127);
        if (x < 128) return [v, o + i + 1];
      }
      return [v, o + 9];
    };
    const walk = (n, leaf, depth) => {
      if (depth > 32 || n < 1 || n * ps > b.length) throw new Error('bad page');
      const base = (n - 1) * ps, hdr = base + (n === 1 ? 100 : 0), cells = b.readUInt16BE(hdr + 3);
      if (b[hdr] === 0x0d) { for (let i = 0; i < cells; i++) leaf(base + b.readUInt16BE(hdr + 8 + 2 * i)); return; }
      if (b[hdr] !== 0x05) throw new Error('not a table page');
      for (let i = 0; i < cells; i++) walk(b.readUInt32BE(base + b.readUInt16BE(hdr + 12 + 2 * i)), leaf, depth + 1);
      walk(b.readUInt32BE(hdr + 8), leaf, depth + 1);
    };
    const SIZES = [0, 1, 2, 3, 4, 6, 8, 8, 0, 0, 0, 0];
    let root = 0;
    walk(1, (o) => {
      const [, a] = varint(o), [, p] = varint(a), [hl, q] = varint(p);
      const types = [];
      for (let h = q; h < p + hl;) { const [t, nx] = varint(h); types.push(t); h = nx; }
      const cols = [];
      for (let i = 0, d = p + hl; i < 4 && i < types.length; i++) {
        const t = types[i], len = t >= 12 ? (t - (t % 2 ? 13 : 12)) / 2 : SIZES[t];
        cols.push({ t, o: d, len }); d += len;
      }
      const str = (c) => (c ? b.toString('utf8', c.o, c.o + c.len) : '');
      if (str(cols[0]) !== 'table' || str(cols[1]) !== table || !cols[3]) return;
      const c = cols[3];
      root = c.t === 8 ? 0 : c.t === 9 ? 1 : [...b.subarray(c.o, c.o + c.len)].reduce((v, x) => v * 256 + x, 0);
    }, 0);
    if (!root) return 0;
    let rows = 0;
    walk(root, () => { rows++; }, 0);
    return rows;
  } catch { return -1; }
}
const get = (o, keys) => keys.reduce((x, k) => (x && typeof x === 'object' ? x[k] : undefined), o);

/** Removes each key path from a JSON file, written back in place of it (a temporary file renamed);
 *  a file that is absent or not JSON is left as it is. Whether anything was removed. */
function scrubFile(file, paths) {
  const o = read(file);
  if (!o) return false;
  let n = 0;
  for (const keys of paths) {
    const parent = get(o, keys.slice(0, -1));
    if (parent && typeof parent === 'object' && keys[keys.length - 1] in parent) { delete parent[keys[keys.length - 1]]; n++; }
  }
  if (!n) return false;
  fs.writeFileSync(`${file}.pt-scrub`, JSON.stringify(o));
  fs.renameSync(`${file}.pt-scrub`, file);
  return true;
}

function audit(dir) {
  const problems = [];
  const ls = read(path.join(dir, 'Local State'));
  const prefs = read(path.join(dir, 'Default', 'Preferences'));
  if (!ls || !prefs) problems.push('no profile');
  if (get(ls, LOCAL_STATE[0]) !== undefined) problems.push('a UMA client id (client_id2)');
  if (prefs && get(prefs, ['signin', 'allowed']) !== false) problems.push('browser sign-in on (signin.allowed)');
  let gcm = [];
  try { gcm = fs.readdirSync(path.join(dir, 'Default', GCM_STORE)).filter((f) => !GCM_FRESH.has(f)); } catch { /* none */ }
  if (gcm.length) problems.push(`a GCM check-in (${gcm.slice(0, 4).join(', ')})`);
  for (const [file, table, what] of NETWORK_TABLES) {
    for (const f of [path.join(dir, 'Default', file), path.join(dir, 'Default', 'Network', file)]) {
      const n = sqliteRows(f, table);
      if (n) problems.push(n < 0 ? `an unreadable ${file} (${path.relative(dir, f)})` : `${n} ${what}${n === 1 ? '' : 's'} (${path.relative(dir, f)})`);
    }
  }
  let cache = [];
  try { cache = fs.readdirSync(path.join(dir, 'Default', 'Cache', 'Cache_Data')).filter((f) => /^[0-9a-f]{16}_[0-9s]$/.test(f)); } catch { /* none */ }
  if (cache.length) problems.push(`${cache.length} HTTP cache entr${cache.length === 1 ? 'y' : 'ies'}`);
  return problems;
}

function scrub(dir) {
  const done = [];
  if (scrubFile(path.join(dir, 'Local State'), LOCAL_STATE)) done.push('Local State');
  if (scrubFile(path.join(dir, 'Default', 'Preferences'), PREFERENCES)) done.push('Preferences');
  const g = path.join(dir, 'Default', GCM_STORE);
  if (fs.existsSync(g)) { fs.rmSync(g, { recursive: true, force: true }); done.push(GCM_STORE); }
  return done;
}

// ── the browser process's random state (reseed) ────────────────────────────────────────────────
//
// BoringSSL (Chromium's RAND_bytes, and base::RandBytes on it) keeps a generator per thread and
// mixes RDRAND into each draw only on Intel; elsewhere, with fork detection on, it mixes in nothing
// (crypto/fipsmodule/rand/rand.cc.inc). Its fork detection is one anonymous page with
// MADV_WIPEONFORK, holding the 32-bit 1 it stored (crypto/rand/fork_detect.cc): a fork hands the
// child that page zeroed, and the child's next draw counts a fork, stores 1 again and makes every
// thread reseed from the kernel. A restore is not a fork: every clone resumes the page at 1 and the
// image's generators, which then give each clone the same bytes (three CRIU restores of one CfT 159
// process image on AMD: the same 17 of 17 browser-process ids). Setting the page to 0 is what the
// fork would have done (the same three restores: 0 of 17 alike).

/** Chromium's executables, by the name /proc/<pid>/exe gives. */
const CHROMIUM_EXES = new Set(['chrome', 'chromium', 'chrome-headless-shell', 'headless_shell']);
const PAGE = 4096;
/** A wipe-on-fork mapping is read whole up to this size; a larger one is a failure, not a skip.
 *  BoringSSL's is one page; the kernel merges neighbours (a zygote's children hold two flag pages
 *  in one 8 KiB mapping, Prod 2026-12-14). */
const MAX_FLAG_MAPPING = 256 * PAGE;
/** Killed at every restore once it is decided (image.ts KILL_RESEEDED, after the clock wait), and
 *  started again as new processes, whose flags a fork or an exec makes their own. */
const KILLED_AT_RESTORE = /--type=renderer|network\.mojom\.NetworkService/;

/** The anonymous read-write mappings marked wipe-on-fork, from a process's smaps: [start, end). One
 *  pass over the text (VmFlags closes each mapping's block, its header opens it). */
function wipeOnForkMappings(smaps) {
  const out = [];
  for (let pos = 0; pos < smaps.length;) {
    const i = smaps.indexOf('\nVmFlags:', pos);
    if (i < 0) break;
    const j = smaps.indexOf('\n', i + 1), end = j < 0 ? smaps.length : j;
    if (/ wf\b/.test(smaps.slice(i, end))) {
      const m = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ (\d+)/.exec(smaps.slice(pos, smaps.indexOf('\n', pos)));
      if (m && m[3] === 'rw-p' && m[4] === '0') out.push([parseInt(m[1], 16), parseInt(m[2], 16)]);
    }
    pos = end + 1;
  }
  return out;
}

/** A page as BoringSSL leaves its flag: the 32-bit 1, then zeros. */
const holdsFlag = (b) => b.length === PAGE && b.readUInt32LE(0) === 1 && !b.subarray(4).some((x) => x !== 0);

/** Every Chromium process by pid and kind (browser, killed at the restore, or kept), and why any
 *  process could not be told apart (a process that is gone is not one). */
function chromiumProcesses(proc = '/proc') {
  const list = [], why = [];
  for (const d of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    let exe;
    try { exe = fs.readlinkSync(`${proc}/${d}/exe`); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') why.push(`${d}: exe ${e.code}`); continue; }
    if (!CHROMIUM_EXES.has(path.basename(exe).replace(/ \(deleted\)$/, ''))) continue;
    let cmd;
    try { cmd = fs.readFileSync(`${proc}/${d}/cmdline`, 'latin1'); } catch (e) { if (fs.existsSync(`${proc}/${d}`)) why.push(`${d}: cmdline ${e.code}`); continue; }
    if (!cmd) continue; // exited, a zombie
    list.push({ pid: Number(d), kind: !cmd.includes('--type=') ? 'browser' : KILLED_AT_RESTORE.test(cmd) ? 'killed' : 'kept' });
  }
  return { list, why };
}

/** Each page of a process's wipe-on-fork mappings: calls f(address, the page) and returns what to
 *  write, or nothing. Throws what it could not read or write. */
function eachFlagPage(pid, proc, write, f) {
  const maps = wipeOnForkMappings(fs.readFileSync(`${proc}/${pid}/smaps`, 'latin1'));
  if (!maps.length) return;
  const fd = fs.openSync(`${proc}/${pid}/mem`, write ? 'r+' : 'r');
  try {
    for (const [start, end] of maps) {
      if (end - start > MAX_FLAG_MAPPING) throw new Error(`a wipe-on-fork mapping of ${(end - start) / PAGE} pages at ${start.toString(16)}`);
      const b = Buffer.alloc(end - start);
      if (fs.readSync(fd, b, 0, b.length, start) !== b.length) throw new Error(`${start.toString(16)} unreadable`);
      for (let o = 0; o < b.length; o += PAGE) {
        const page = b.subarray(o, o + PAGE);
        if (!holdsFlag(page)) continue;
        f(start + o);
        if (write && fs.writeSync(fd, Buffer.alloc(4), 0, 4, start + o) !== 4) throw new Error(`${(start + o).toString(16)} not written`);
      }
    }
  } finally { fs.closeSync(fd); }
}

/** The pages holding the flag now, in each process a restore keeps (flags). */
function flagPages(proc = '/proc') {
  return chromiumProcesses(proc).list.filter((p) => p.kind !== 'killed').map((p) => {
    const pages = [];
    try { eachFlagPage(p.pid, proc, false, (a) => pages.push(a)); } catch { /* gone */ }
    return { ...p, pages };
  });
}

/** The restore's reseed (above): { ok, why, zeroed, procs, killed }. `killed`: the flags set in the
 *  processes killed next, as far as they could be (what failed there fails nothing). */
function reseedForkFlags(proc = '/proc') {
  const { list, why } = chromiumProcesses(proc);
  let zeroed = 0, procs = 0, killed = 0, browser = false;
  for (const p of list) {
    if (p.kind === 'killed') {
      try { eachFlagPage(p.pid, proc, true, () => { killed++; }); } catch { /* killed next all the same */ }
      continue;
    }
    procs++;
    try {
      eachFlagPage(p.pid, proc, true, () => { zeroed++; if (p.kind === 'browser') browser = true; });
    } catch (e) {
      if (fs.existsSync(`${proc}/${p.pid}/cmdline`) && fs.readFileSync(`${proc}/${p.pid}/cmdline`, 'latin1')) why.push(`${p.kind} ${p.pid}: ${e.code || e.message}`);
    }
  }
  if (!browser) why.push('the browser process: no fork-detection flag set to 0');
  return { ok: why.length === 0, why, zeroed, procs, killed };
}

/** One CDP session on the browser target at `port`: send(method, params, sessionId), close(). */
async function browser(port) {
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id && pend.has(x.id)) { pend.get(x.id)(x.error ? null : x.result || {}); pend.delete(x.id); } };
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  return {
    send: (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); }),
    close: () => ws.close(),
  };
}

/** The cookie store writes its changes about every 30 s (Chromium's SQLitePersistentCookieStore). */
const COOKIE_COMMIT_MS = 31_000;

async function clean(port) {
  const c = await browser(port);
  const cookies = ((await c.send('Storage.getCookies')) || {}).cookies || [];
  if (cookies.length && !(await c.send('Storage.clearCookies'))) throw new Error('Storage.clearCookies failed');
  // The HTTP cache is cleared from a page's Network domain: a blank page made for it, then closed.
  const t = await c.send('Target.createTarget', { url: 'about:blank' });
  const a = t && await c.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  const cleared = a && await c.send('Network.clearBrowserCache', {}, a.sessionId);
  if (t) await c.send('Target.closeTarget', { targetId: t.targetId });
  c.close();
  if (!cleared) throw new Error('Network.clearBrowserCache failed');
  console.log(`[pt-browser] the builder's network state cleared (${cookies.length} cookie${cookies.length === 1 ? '' : 's'}, the HTTP cache)`);
  if (cookies.length) await new Promise((r) => setTimeout(r, COOKIE_COMMIT_MS));
}

async function closePages(port) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  for (const t of list) if (t.type === 'page') await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`).catch(() => {});
}

module.exports = {
  audit, scrub, sqliteRows, LOCAL_STATE, PREFERENCES,
  wipeOnForkMappings, holdsFlag, chromiumProcesses, flagPages, reseedForkFlags,
};

if (require.main === module) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === 'audit') {
    const p = audit(arg);
    if (p.length) { console.log(p.join('; ')); process.exit(1); }
  } else if (cmd === 'scrub') {
    const d = scrub(arg);
    if (d.length) console.log(`[pt-browser] the image's profile identifiers removed (${d.join(', ')})`);
  } else if (cmd === 'clean') {
    clean(Number(arg)).catch((e) => { console.log(`[pt-browser] the builder's network state was not cleared: ${e.message}`); process.exit(1); });
  } else if (cmd === 'close') {
    closePages(Number(arg)).catch((e) => { console.log(`[pt-browser] the image's tabs were not closed: ${e.message}`); process.exit(1); });
  } else if (cmd === 'flags') {
    process.stdout.write(`${JSON.stringify(flagPages())}\n`);
  } else if (cmd === 'reseed') {
    const t0 = Date.now();
    const r = reseedForkFlags();
    if (r.ok) console.log(`[pt-browser] live image: random state reseeded (${r.zeroed} fork flag${r.zeroed === 1 ? '' : 's'} set to 0 in ${r.procs} process${r.procs === 1 ? '' : 'es'}, ${r.killed} in those killed next) in ${Date.now() - t0} ms`);
    else { console.log(`[pt-browser] live image: random state not reseeded: ${r.why.slice(0, 6).join('; ')}`); process.exit(1); }
  } else {
    console.log('usage: live-profile.js audit|scrub <profile dir> | close|clean <port> | flags | reseed');
    process.exit(2);
  }
}
