// The in-guest half of full profiles: a Node script run inside the browser's sandbox (execInvm),
// as root, with the image's own tools only (node 22 with zstd in zlib, GNU tar, setpriv). The
// control plane moves the bytes; this script stops Chromium, copies or swaps its profile
// directory, and lets it start again.
//
//   archive-capture <json>  Chromium closed gracefully (CDP Browser.close, so its cookie store and
//                           databases are flushed and consistent), the profile directory tarred
//                           as the browser user minus `exclude`, zstd-compressed into `out` (a new
//                           0600 file in a root-only directory), Chromium let start again. Prints
//                           {"ok":true,"path","bytes","unpacked_bytes","chromium_version"}.
//   archive-load <json>     The archive in `stage` (part-00000, part-00001, ... in order) unpacked
//                           as the browser user into a new directory beside the profile, minus
//                           `exclude`; then Chromium stopped, the directories swapped by rename,
//                           its lock files removed, and Chromium let start again on the loaded
//                           profile. Refused (code profile_chromium_newer) when the running Chromium
//                           is older than `version`, the one that wrote the profile.
//   archive-wipe <json>     The same swap with an empty directory: Chromium starts again on a fresh
//                           profile, with every tab, cookie, store, cache and worker of the old one
//                           gone. A storage-state load-profile then loads into it (profiles.ts).
//
// Either prints {"ok":false,"error":"...","code"?} and exits 1 on failure. Nothing here prints a
// file's content.
//
// The supervisor (image.ts) restarts Chromium within a second of its exit. So that it does not
// start one on a half-swapped or half-copied directory, the script stops the supervisor's shell
// (SIGSTOP; the parent of Chromium's browser process) for the few seconds the copy or the swap
// takes, and continues it (SIGCONT) when done, on every way out: the exit handler, and a detached
// watchdog that continues it after HOLD_MAX_S should this script itself be killed. The copy has
// HOLD_COPY_S from the stop to finish, else it is given up and Chromium let go: inside the control
// plane's exec timeout (profiles.ts CAPTURE_TIMEOUT_MS), so the control plane always hears the
// answer and never leaves Chromium stopped. Open tabs and CDP connections do not survive the restart.
//
// After unpacking, a load walks the new directory without following links and refuses anything
// but regular files and directories, setuid or setgid bits, and more entries than the control
// plane allows: whatever the archive checker and GNU tar read differently, no link is swapped in.
// Then it takes out of the new directory what would make Chromium run or trust something the
// archive brought (SCRUB_PROFILE_JS): everything at its top level but Local State, Last Version and
// Default/ (external extensions, native messaging hosts, other profiles), registered extensions and
// their storage, a cached policy, chrome://flags experiments, stored certificate decisions and file
// grants, the proxy and DNS settings, and automatic sign-in. An archive with no Default/ is refused.

/** The watchdog a hold starts, as `sh -c HOLD_WATCHDOG_SH HOLD_WATCHDOG_NAME <hold file> <hold id>
 *  <supervisor pid> <seconds>`, in its own process group. It continues the supervisor only while the
 *  hold file still names its hold: a hold that ended, or one a later hold replaced, leaves it a
 *  no-op. The name lets releaseHoldCmd find and end it. */
export const HOLD_WATCHDOG_NAME = 'pt-profile-hold-watchdog';
export const HOLD_WATCHDOG_SH = 'sleep "$4"; [ "$(cat "$1" 2>/dev/null)" = "$2" ] && rm -f "$1" && kill -CONT "$3"';

/**
 * What a full profile may not bring into a browser, taken out of a freshly unpacked user-data-dir
 * (argv[1]) before it is swapped in, as the browser user.
 *
 * The top level keeps only what a profile is: `Local State`, `Last Version` (the Chromium that wrote
 * it) and the `Default` profile directory. Everything else goes, whatever its name: Chromium reads more
 * there than a profile's state. `External Extensions/<id>.json` with a .crx beside it installs an
 * extension at Chromium's start (measured, Chrome for Testing 159: it installed and ran, no prompt);
 * `NativeMessagingHosts/` names programs an extension may start as the browser user; another profile
 * directory is a second set of settings to open. A name is not judged: nothing outside the three is kept.
 *
 * Chromium starts whatever a profile's Preferences register under extensions.settings, from any path in
 * the guest, with the permissions the entry grants (the cookies API included, whatever the browser's CDP
 * access), and an unpacked one once the same file turns developer mode on (measured on Dev, Chrome for
 * Testing 155: an extension planted in an uploaded archive loaded and read an httpOnly cookie in a
 * restricted browser; Chromium on Linux does not check the files' MACs). So Default's Preferences and
 * Secure Preferences lose extensions.settings (and its MACs) whole, its developer mode, and its stored
 * certificate decisions (a passed warning loads with no warning again, whatever the policy says now),
 * and its installed extensions (Extensions/) go. No entry is kept by what it says it is: its location
 * field is the archive's to write. Chromium's own (component) extensions register again at its start,
 * and a browser's attached extensions come from its command line, not its profile. The extensions' own
 * storage goes with them (Local, Sync and Managed Extension Settings, Extension State, Rules, Scripts
 * and Cookies), and so does Default/Policy, the profile's cached policy. Local State loses chrome://flags
 * experiments (switches Chromium applies at its start) and the profile it would open
 * (profile.last_used): Chromium opens Default.
 *
 * The network path is the browser's, never the archive's: Preferences' and Local State's `proxy` (a
 * profile's proxy carries the browser's traffic when its command line names none) and Local State's
 * `dns_over_https` (the resolver) go. So do a site's stored File System Access grants and the
 * automatic sign-in switch (credentials_enable_autosignin, set false: a page's
 * navigator.credentials.get with mediation "silent" never gets a saved password without a person).
 *
 * An archive with no Default/ directory is refused, rather than loaded as an empty profile.
 *
 * Every file it reads is written back from what it parsed, so no byte the parse did not see stays (two
 * parsers that disagree on duplicate keys or escapes read one file). One that does not parse as a JSON
 * object is removed: Chromium starts that file from its defaults. Prints {"ok":true,"extensions":n,"removed":m},
 * or {"ok":false,"error":"..."} and exits 1.
 */
/** What the top level of a loaded user-data-dir keeps (SCRUB_PROFILE_JS): `Default` as a directory, the
 *  other two as files. */
export const PROFILE_TOP_LEVEL_KEPT = ['Local State', 'Last Version', 'Default'] as const;
/** What Default/ loses whole (SCRUB_PROFILE_JS): installed extensions and their storage, and the
 *  profile's cached policy. */
export const PROFILE_DEFAULT_DROPPED = ['Extensions', 'Local Extension Settings', 'Sync Extension Settings', 'Managed Extension Settings',
  'Extension State', 'Extension Rules', 'Extension Scripts', 'Extension Cookies', 'Extension Cookies-journal', 'Policy'] as const;
/** The content settings a site's File System Access grants live under (SCRUB_PROFILE_JS). */
const FILE_SYSTEM_GRANTS = ['file_system_access_chooser_data', 'file_system_access_extended_permission', 'file_system_access_restore_permission',
  'file_system_read_guard', 'file_system_write_guard', 'file_system_last_picked_directory'] as const;
export const SCRUB_PROFILE_JS = `const fs = require('fs'), path = require('path');
const root = process.argv[1];
const KEEP = ${JSON.stringify(PROFILE_TOP_LEVEL_KEPT)}, DROP = ${JSON.stringify(PROFILE_DEFAULT_DROPPED)}, GRANTS = ${JSON.stringify(FILE_SYSTEM_GRANTS)};
const obj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
let extensions = 0, removed = 0;
function scrub(f, edit) {
  let st;
  try { st = fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!st.isFile()) throw new Error(JSON.stringify(path.relative(root, f)) + ' is not a regular file');
  let v = null;
  try { v = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
  if (!obj(v)) { fs.rmSync(f, { force: true }); return; }
  edit(v);
  const t = f + '.pt-scrub';
  fs.rmSync(t, { force: true });
  fs.writeFileSync(t, JSON.stringify(v), { mode: st.mode & 0o777, flag: 'wx' });
  fs.renameSync(t, f);
}
function prefs(p) {
  if (obj(p.extensions)) {
    if (obj(p.extensions.settings)) extensions += Object.keys(p.extensions.settings).length;
    delete p.extensions.settings;
    if (obj(p.extensions.ui)) delete p.extensions.ui.developer_mode;
  }
  if (obj(p.protection) && obj(p.protection.macs) && obj(p.protection.macs.extensions)) delete p.protection.macs.extensions.settings;
  if (obj(p.profile) && obj(p.profile.content_settings) && obj(p.profile.content_settings.exceptions)) {
    const ex = p.profile.content_settings.exceptions;
    delete ex.ssl_cert_decisions;
    for (const g of GRANTS) delete ex[g];
  }
  delete p.proxy;
  p.credentials_enable_autosignin = false;
}
try {
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const kept = KEEP.includes(e.name) && (e.name === 'Default' ? e.isDirectory() : e.isFile());
    if (!kept) { fs.rmSync(path.join(root, e.name), { recursive: true, force: true }); removed++; }
  }
  const dir = path.join(root, 'Default');
  if (!fs.existsSync(dir)) throw new Error('the archive holds no Default profile directory (the user-data-dir\\'s Default/): it is not a Chromium profile');
  scrub(path.join(dir, 'Preferences'), prefs);
  scrub(path.join(dir, 'Secure Preferences'), prefs);
  for (const n of DROP) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  scrub(path.join(root, 'Local State'), (l) => {
    if (obj(l.browser)) delete l.browser.enabled_labs_experiments;
    if (obj(l.profile)) { delete l.profile.last_used; delete l.profile.last_active_profiles; }
    delete l.proxy;
    delete l.dns_over_https;
  });
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, error: String(e && e.message || e) }) + '\\n');
  process.exit(1);
}
process.stdout.write(JSON.stringify({ ok: true, extensions, removed }) + '\\n');
`;

export const ARCHIVE_GUEST_SCRIPT = String.raw`
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { spawn, spawnSync } = require('child_process');
const [mode, raw] = process.argv.slice(1);
const HOLD_COPY_S = 90;
const HOLD_MAX_S = 110;
const WATCHDOG_NAME = ${JSON.stringify(HOLD_WATCHDOG_NAME)};
const WATCHDOG_SH = ${JSON.stringify(HOLD_WATCHDOG_SH)};
const SCRUB_JS = ${JSON.stringify(SCRUB_PROFILE_JS)};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function answer(o) { process.stdout.write(JSON.stringify(o) + '\n'); process.exit(o.ok ? 0 : 1); }
function fail(error, code) { answer(code ? { ok: false, error, code } : { ok: false, error }); }
let a = null;
try { a = JSON.parse(raw); } catch {}
if (!a || typeof a.dir !== 'string' || !a.dir.startsWith('/')) fail('bad arguments');

function procs() {
  const out = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(d)) continue;
    try {
      const st = fs.readFileSync('/proc/' + d + '/stat', 'utf8');
      const r = st.lastIndexOf(')');
      const f = st.slice(r + 2).split(' ');
      out.push({ pid: +d, comm: st.slice(st.indexOf('(') + 1, r), state: f[0], ppid: +f[1], cmd: fs.readFileSync('/proc/' + d + '/cmdline', 'utf8').split('\0') });
    } catch {}
  }
  return out;
}
const isChrome = (p) => /^(chromium|chrome)/.test(p.comm) && p.state !== 'Z';
const gone = (pid) => { try { const s = fs.readFileSync('/proc/' + pid + '/stat', 'utf8'); return s.slice(s.lastIndexOf(')') + 2)[0] === 'Z'; } catch { return true; } };

// Chromium's browser process on this profile, every process under it, and the shell that restarts it.
function browserOf() {
  const ps = procs();
  const mains = ps.filter((p) => isChrome(p) && p.cmd.includes('--user-data-dir=' + a.dir) && !p.cmd.some((x) => x.startsWith('--type=')));
  if (mains.length !== 1) return { error: mains.length ? 'more than one Chromium runs on the profile' : 'Chromium is not running on the profile' };
  const m = mains[0];
  if (m.ppid <= 1) return { error: 'Chromium has no supervisor that restarts it' };
  const kids = new Map();
  for (const p of ps) { if (!kids.has(p.ppid)) kids.set(p.ppid, []); kids.get(p.ppid).push(p.pid); }
  const tree = [];
  const q = [m.pid];
  while (q.length) for (const k of kids.get(q.pop()) || []) { tree.push(k); q.push(k); }
  let exe = null;
  try { exe = fs.readlinkSync('/proc/' + m.pid + '/exe'); } catch {}
  return { pid: m.pid, sup: m.ppid, tree, exe };
}

// The supervisor holds still until release(), on every way out of this script. The hold file (in
// the root-only staging directory) names the current hold; writing it ends any earlier hold's
// watchdog's say, and release removes it before the watchdog could act.
function hold(b, holdFile) {
  const id = process.pid + '-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  fs.writeFileSync(holdFile, id, { mode: 0o600 });
  const dog = spawn('sh', ['-c', WATCHDOG_SH, WATCHDOG_NAME, holdFile, id, String(b.sup), String(HOLD_MAX_S)], { detached: true, stdio: 'ignore' });
  dog.unref();
  process.kill(b.sup, 'SIGSTOP');
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    try { if (fs.readFileSync(holdFile, 'utf8') === id) fs.unlinkSync(holdFile); } catch {}
    try { process.kill(-dog.pid, 'SIGKILL'); } catch {}
    try { process.kill(b.sup, 'SIGCONT'); } catch {}
  };
  process.on('exit', release);
  return release;
}

// Chromium gone: closed through its DevTools endpoint first when asked (it flushes its stores),
// then killed with every process under it.
async function stop(b, graceful) {
  if (graceful && a.port) {
    try {
      const v = await (await fetch('http://127.0.0.1:' + a.port + '/json/version', { signal: AbortSignal.timeout(5000) })).json();
      const ws = new WebSocket(v.webSocketDebuggerUrl);
      await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; setTimeout(no, 5000); });
      ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
    } catch {}
    for (let i = 0; i < 150 && !gone(b.pid); i++) await sleep(100);
  }
  for (let i = 0; i < 100; i++) {
    const left = procs().filter((p) => isChrome(p) && (p.pid === b.pid || b.tree.includes(p.pid) || p.cmd.includes('--user-data-dir=' + a.dir)));
    if (!left.length) return true;
    for (const p of left) { try { process.kill(p.pid, 'SIGKILL'); } catch {} }
    await sleep(100);
  }
  return false;
}

function dropLocks(dir) {
  for (const f of fs.readdirSync(dir)) if (f.startsWith('Singleton')) { try { fs.unlinkSync(path.join(dir, f)); } catch {} }
}

const run = (argv, opts) => spawn(argv[0], argv.slice(1), opts);
const asUser = (argv) => a.user ? ['setpriv', '--reuid=' + a.user, '--regid=' + a.user, '--init-groups', '--', ...argv] : argv;
const excludes = () => (a.exclude || []).map((p) => '--exclude=' + p);

// A root-only directory for the archive: made here, never a link.
function stageDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) throw new Error('the staging directory is not ours');
  fs.chmodSync(dir, 0o700);
}

function waitExit(child) { return new Promise((r) => child.on('close', (code, sig) => r(code === null ? 128 : code))); }

async function tarTo(file, deadline) {
  const t = run(asUser(['tar', '-C', a.dir, '--sort=name', '--numeric-owner', ...excludes(), '-cf', '-', '.']), { stdio: ['ignore', 'pipe', 'pipe'], cwd: '/' });
  let err = '', unpacked = 0, bytes = 0, over = null;
  t.stderr.on('data', (d) => { err = (err + d).slice(-1500); });
  const z = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } });
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  const w = fs.createWriteStream(null, { fd });
  t.stdout.on('data', (d) => { unpacked += d.length; if (!over && unpacked > a.maxUnpacked) { over = 'the profile unpacks to more than ' + a.maxUnpacked + ' bytes'; t.kill('SIGKILL'); } });
  z.on('data', (d) => { bytes += d.length; if (!over && bytes > a.maxBytes) { over = 'the profile archive is over ' + a.maxBytes + ' bytes'; t.kill('SIGKILL'); } });
  t.stdout.pipe(z).pipe(w);
  const timer = setTimeout(() => { if (!over) { over = 'the copy took longer than ' + HOLD_COPY_S + ' s'; t.kill('SIGKILL'); } }, Math.max(0, deadline - Date.now()));
  const [code] = await Promise.all([waitExit(t), new Promise((r) => w.on('close', r))]);
  clearTimeout(timer);
  if (over) throw Object.assign(new Error(over), over.startsWith('the copy took') ? {} : { code: 'payload_too_large' });
  // Chromium is stopped, so no file of the profile may change while it is read (tar's exit 1):
  // one that did means something started it again, and the copy is not consistent.
  if (code === 1) throw new Error('a file of the profile changed while it was copied, so Chromium was not stopped');
  if (code !== 0) throw new Error('tar exited ' + code + ': ' + err.trim().split('\n').pop());
  return { bytes, unpacked };
}

async function untarInto(dest) {
  const t = run(asUser(['tar', '-C', dest, '-xf', '-', '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir',
    '--delay-directory-restore', '--warning=no-unknown-keyword', '--warning=no-timestamp', ...excludes()]), { stdio: ['pipe', 'ignore', 'pipe'], cwd: '/' });
  let err = '';
  t.stderr.on('data', (d) => { err = (err + d).slice(-1500); });
  t.stdin.on('error', () => {});
  const z = zlib.createZstdDecompress();
  let zerr = null;
  z.on('error', (e) => { zerr = e; t.kill('SIGKILL'); });
  z.pipe(t.stdin);
  const feed = (async () => {
    for (let i = 0; i < a.parts; i++) {
      const p = path.join(a.stage, 'part-' + String(i).padStart(5, '0'));
      await new Promise((ok, no) => { const r = fs.createReadStream(p); r.on('error', no); r.on('end', ok); r.pipe(z, { end: false }); });
    }
    z.end();
  })();
  const [code] = await Promise.all([waitExit(t), feed.catch((e) => { t.kill('SIGKILL'); throw e; })]);
  if (zerr) throw new Error('the archive does not decompress: ' + zerr.message);
  if (code !== 0) throw new Error('tar exited ' + code + ': ' + err.trim().split('\n').pop());
}

// Every entry under dir, never following a link: regular files and directories only, no setuid or
// setgid, at most a.maxEntries of them.
function verifyTree(dir) {
  let n = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p);
      if (++n > (a.maxEntries || 200000)) throw new Error('the profile holds more than ' + (a.maxEntries || 200000) + ' entries');
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) throw new Error(JSON.stringify(rel.slice(0, 120)) + ' is a symbolic link');
      if (!st.isFile() && !st.isDirectory()) throw new Error(JSON.stringify(rel.slice(0, 120)) + ' is not a regular file or a directory');
      if (st.mode & 0o6000) throw new Error(JSON.stringify(rel.slice(0, 120)) + ' is setuid or setgid');
      if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
}

// What the profile may not bring (SCRUB_PROFILE_JS), taken out as the browser user, who owns the tree.
function scrubProfile(dir) {
  const argv = asUser([process.execPath, '-e', SCRUB_JS, dir]);
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 60000, cwd: '/' });
  let ans = null;
  try { ans = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch {}
  if (r.status !== 0 || !ans || ans.ok !== true) throw new Error(String(ans && ans.error || ('its settings could not be checked: ' + ((r.stderr || '').trim().split('\n').pop() || 'exit ' + r.status))).slice(0, 300));
}

function chromiumVersion(b) {
  if (!b.exe) return null;
  const r = spawnSync(b.exe, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const m = /([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+)/.exec(r.stdout || '');
  return m ? m[1] : null;
}
function newer(x, y) {
  const p = x.split('.').map(Number), q = y.split('.').map(Number);
  for (let i = 0; i < 4; i++) if (p[i] !== q[i]) return p[i] > q[i];
  return false;
}
function lastVersion() {
  try {
    const f = path.join(a.dir, 'Last Version');
    if (!fs.lstatSync(f).isFile()) return null;
    const v = fs.readFileSync(f, 'utf8').trim();
    return /^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$/.test(v) ? v : null;
  } catch { return null; }
}

async function capture() {
  try { if (!fs.lstatSync(a.dir).isDirectory()) fail('the profile directory is missing'); } catch { fail('the profile directory is missing'); }
  const b = browserOf();
  if (b.error) fail(b.error);
  stageDir(path.dirname(a.out));
  const release = hold(b, path.join(path.dirname(a.out), 'hold'));
  const deadline = Date.now() + HOLD_COPY_S * 1000;
  let r;
  try {
    if (!(await stop(b, true))) throw new Error('Chromium did not stop');
    r = await tarTo(a.out, deadline);
    // Still stopped after the copy: a Chromium on the profile now means the copy raced it.
    if (procs().some((p) => isChrome(p) && p.cmd.includes('--user-data-dir=' + a.dir))) throw new Error('Chromium started again during the copy');
  } catch (e) {
    try { fs.unlinkSync(a.out); } catch {}
    dropLocks(a.dir);
    release();
    fail(String(e && e.message || e), e && e.code);
  }
  dropLocks(a.dir);
  release();
  answer({ ok: true, path: a.out, bytes: r.bytes, unpacked_bytes: r.unpacked, chromium_version: lastVersion() });
}

async function load() {
  const b = browserOf();
  if (b.error) fail(b.error);
  const have = chromiumVersion(b);
  if (!have) fail('the version of the running Chromium could not be read');
  if (newer(a.version, have)) {
    fail('this profile was written by Chromium ' + a.version + ', newer than this browser\'s Chromium ' + have
      + '; a profile never loads into an older Chromium, whose storage formats may not read it', 'profile_chromium_newer');
  }
  const fresh = freshDir();
  try {
    await untarInto(fresh);
    verifyTree(fresh);
    scrubProfile(fresh);
  } catch (e) {
    spawn('rm', ['-rf', fresh], { detached: true, stdio: 'ignore' }).unref();
    fail('the profile could not be unpacked: ' + String(e && e.message || e));
  }
  await swapIn(b, fresh, path.join(path.dirname(a.stage), 'hold'));
  try { fs.rmSync(a.stage, { recursive: true, force: true }); } catch {}
  answer({ ok: true, chromium_version: have });
}

// A new, empty directory beside the profile, owned by the browser user.
function freshDir() {
  const tag = Date.now().toString(36) + '-' + process.pid;
  const fresh = path.join(path.dirname(a.dir), '.' + path.basename(a.dir) + '.new-' + tag);
  try {
    // mkdir never follows a link at its last component, and fails on anything already there.
    fs.mkdirSync(fresh, { mode: 0o700 });
    if (a.user) {
      const id = spawnSync('id', ['-u', a.user], { encoding: 'utf8' }), gid = spawnSync('id', ['-g', a.user], { encoding: 'utf8' });
      fs.lchownSync(fresh, +id.stdout.trim(), +gid.stdout.trim());
    }
  } catch (e) { fail('a new profile directory could not be made: ' + String(e && e.message || e)); }
  return fresh;
}

// Chromium stopped with the supervisor held, the fresh directory swapped in for the profile directory by rename,
// Chromium let start again on it; what was there before goes once Chromium is on its way back.
async function swapIn(b, fresh, holdFile) {
  const old = path.join(path.dirname(a.dir), '.' + path.basename(a.dir) + '.old-' + Date.now().toString(36) + '-' + process.pid);
  const release = hold(b, holdFile);
  try {
    if (!(await stop(b, false))) throw new Error('Chromium did not stop');
    fs.renameSync(a.dir, old);
    try { fs.renameSync(fresh, a.dir); } catch (e) { fs.renameSync(old, a.dir); throw e; }
    dropLocks(a.dir);
  } catch (e) {
    release();
    spawn('rm', ['-rf', fresh], { detached: true, stdio: 'ignore' }).unref();
    fail('the profile could not be swapped in: ' + String(e && e.message || e));
  }
  release();
  run(asUser(['rm', '-rf', old]), { detached: true, stdio: 'ignore' }).unref();
}

async function wipe() {
  const b = browserOf();
  if (b.error) fail(b.error);
  stageDir(a.stage);
  await swapIn(b, freshDir(), path.join(a.stage, 'hold'));
  answer({ ok: true });
}

(mode === 'archive-capture' ? capture() : mode === 'archive-load' ? load() : mode === 'archive-wipe' ? wipe() : Promise.resolve(fail('unknown mode')))
  .catch((e) => fail(String(e && e.message || e)));
`;

/** What archive-capture is told: the profile directory, where to write the archive, Chromium's own
 *  DevTools port, the user to tar as, what to leave out, and the sizes to stop at. */
export type ArchiveCaptureArgs = { dir: string; out: string; port: number; user?: string; exclude: string[]; maxBytes: number; maxUnpacked: number };
/** What archive-load is told: the profile directory, the staged parts, the user to unpack as, what
 *  to leave out, and the Chromium version that wrote the profile. */
export type ArchiveLoadArgs = { dir: string; stage: string; parts: number; user?: string; exclude: string[]; version: string; maxEntries: number };

/** argv for execInvm: capture the running browser's profile directory into `out`. */
export const archiveCaptureCmd = (a: ArchiveCaptureArgs): string[] => ['node', '-e', ARCHIVE_GUEST_SCRIPT, 'archive-capture', JSON.stringify(a)];
/** argv for execInvm: load the staged archive into the running browser's profile directory. */
export const archiveLoadCmd = (a: ArchiveLoadArgs): string[] => ['node', '-e', ARCHIVE_GUEST_SCRIPT, 'archive-load', JSON.stringify(a)];

/** What archive-wipe is told: the profile directory, the user it belongs to, and the root-only staging
 *  directory its hold file goes in. */
export type ArchiveWipeArgs = { dir: string; user?: string; stage: string };
/** argv for execInvm: start the running browser's Chromium again on an empty profile directory. */
export const archiveWipeCmd = (a: ArchiveWipeArgs): string[] => ['node', '-e', ARCHIVE_GUEST_SCRIPT, 'archive-wipe', JSON.stringify(a)];

/** argv for execInvm after a capture whose exec failed (a timeout, a lost guest connection): ends
 *  that capture if it still runs and its watchdog (whole process group, so it can never fire into
 *  a later save), removes the hold file, and continues a supervisor it left stopped, so Chromium
 *  starts again now rather than when the watchdog would have fired. */
export const releaseHoldCmd = (holdFile?: string): string[] => ['sh', '-c',
  'for d in /proc/[0-9]*; do l=$(tr "\\0" " " <$d/cmdline 2>/dev/null) || continue; case "$l" in '
  + '"node -e "*archive-capture*) kill -9 "${d#/proc/}" 2>/dev/null;; '
  + `"sh -c sleep "*${HOLD_WATCHDOG_NAME}*) kill -9 -"\${d#/proc/}" 2>/dev/null;; esac; done; `
  + (holdFile ? 'rm -f "$1"; ' : '')
  + 'for d in /proc/[0-9]*; do s=$(awk \'{print $3}\' $d/stat 2>/dev/null); [ "$s" = T ] || continue; '
  + 'l=$(tr "\\0" " " <$d/cmdline 2>/dev/null); case "$l" in "sh -c exec >>/var/log/pt-app.log"*) kill -CONT "${d#/proc/}";; esac; done; true',
  'pt-profile-release', ...(holdFile ? [holdFile] : [])];
