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
//
// The supervisor runs audit and scrub as the browser user, which owns the profile.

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

module.exports = { audit, scrub, sqliteRows, LOCAL_STATE, PREFERENCES };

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
  } else {
    console.log('usage: live-profile.js audit|scrub <profile dir> | close|clean <port>');
    process.exit(2);
  }
}
