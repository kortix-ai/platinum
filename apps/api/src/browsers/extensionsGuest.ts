// The guest half of a browser's extensions (extensions.ts): what a create with `extensions`
// puts into the browser's guest before Chromium is first handed out.
//
//   1. Each extension's files go into EXTENSION_ROOT/<bex id>/, root's (0755 directories, 0644
//      files): Chromium, as the browser user, reads them and cannot change them.
//   2. A managed policy, EXTENSION_POLICY_FILE, allows them and nothing else to be installed
//      (below), named to sort after every other policy file of ours, since Chromium takes a
//      policy set in two files from the one whose name sorts last.
//   3. `--load-extension=<dirs>` is added to the launch flags ($L/flags, image.ts LAUNCH_DIR),
//      keeping what is there (a proxy's switches), and Chromium is restarted on them: the
//      supervisor starts it again within a second. Chromium reads both only at its start.
//
// One exec does 1 to 3, then one restart, then a check that Chromium loaded every one of them
// (Extensions.getExtensions on its own DevTools port, inside the guest): one it rejected fails the
// create with Chromium's reason. A browser without extensions gets none of it: no file, no
// policy, no switch, no restart (its create never calls this).
//
// A browser with restricted CDP also gets chrome-extension://* in its URLBlocklist, so no page of
// an extension opens in a tab or frame (a client's script, added to every new document, would run
// there with the extension's powers). The extensions' service workers and content scripts are
// not navigations and still run. This file sorts last, so its URLBlocklist replaces the others':
// it carries the restricted policy's entries (image.ts restrictedPolicy) and the headful policy's
// (#4018: HEADFUL_URL_BLOCKS) as well.
//
// Trade-offs, stated (docs/browsers.md):
//   - A headful browser WITHOUT restricted CDP gets no URLBlocklist from this file, so the headful
//     policy's applies and chrome-extension:// is not on it: a person at the live view can open
//     the extension's own pages (its popup, options) from the display, with the extension's
//     powers. That browser's CDP client can do as much and more, so nothing is promised there.
//   - An extension that declares externally_connectable for a site puts window.chrome.runtime in
//     that site's pages (a page can tell an extension is there: a camouflage tell), and a
//     restricted client's page script can then message the extension (runtime.sendMessage) and get
//     whatever its onMessageExternal handler answers. That is the extension's own choice of who
//     may talk to it; restricted CDP keeps the client out of the extension's world, not out of
//     the API the extension opens to the page.
//
// WHY THE POLICY ALLOWS '*' AND BLOCKS THE STORE. `--load-extension` is not an install, but
// Chromium refuses to load ANY unpacked extension while the policy blocks '*' (in
// ExtensionInstallBlocklist or ExtensionSettings), even one whose ID the policy allows by name
// (measured, Chrome for Testing 159, 2026-12-04: blocked '*' plus the ID allowed loaded nothing;
// blocked '*' with no ID left out, nothing). Every browser's base policy blocks '*' (image.ts
// basePolicy), and a headful browser's too (open #4018: no extension a live-view user could install). So with extensions attached, this file (sorting
// after it) allows '*' for the command line, and keeps every way to install one shut instead:
// Chrome Web Store extensions are blocked by their update URL, no site may serve a CRX
// (install_sources []), and only extensions, no apps or themes, are allowed. Measured the same
// day: with a pt-screen.json blocking '*' beside it, the attached extension's content script ran.

import { ulid } from 'ulid';
import { deletePath, execInvm, writeFile } from '../invmAgent';
import { LAUNCH_DIR, RESTART_CHROMIUM_CMD, restrictedPolicy } from './image';
import { EXTENSION_ROOT, extensionDir, type AttachedExtension } from './extensions';

/** Read by Chrome for Testing (the image links /etc/chromium/policies here); sorts after
 *  pt-restricted-cdp.json and pt-screen.json. */
export const EXTENSION_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-x-extensions.json';
const WEB_STORE_UPDATE_URL = 'https://clients2.google.com/service/update2/crx';
const STEP_TIMEOUT_MS = 60_000;

/** Chromium's DevTools port in the guest (image.ts CHROMIUM_CDP_PORT; a test pins the two). */
export const GUEST_DEVTOOLS_PORT = 9222;

/** What the headful browser's own policy (#4018, image.ts screenPolicy) adds to the restricted
 *  URLBlocklist, kept here because this file's list replaces it. TODO(#4018): once screenPolicy is
 *  on main, take the list from it instead of this copy. Until then extensions.test.ts compares the
 *  two as soon as image.ts exports screenPolicy, and fails when they differ. */
export const HEADFUL_URL_BLOCKS: readonly string[] = ['view-source:*', 'javascript://*'];

/** The managed policy of a browser with these extensions (see the top); `restricted` adds the URLBlocklist. */
export function extensionPolicy(chromeIds: readonly string[], opts: { restricted?: boolean } = {}) {
  const r = restrictedPolicy(GUEST_DEVTOOLS_PORT);
  return {
    ...(opts.restricted ? {
      URLBlocklist: [...r.URLBlocklist, ...HEADFUL_URL_BLOCKS, 'chrome-extension://*'],
      URLAllowlist: [...r.URLAllowlist],
    } : {}),
    ExtensionInstallBlocklist: [] as string[],
    ExtensionInstallAllowlist: [...chromeIds],
    ExtensionInstallSources: [] as string[],
    ExtensionAllowedTypes: ['extension'],
    ExtensionSettings: <Record<string, Record<string, unknown>>>{
      '*': { installation_mode: 'allowed', install_sources: [] as string[], allowed_types: ['extension'] },
      [`update_url:${WEB_STORE_UPDATE_URL}`]: { installation_mode: 'blocked' },
      ...Object.fromEntries(chromeIds.map((id) => [id, { installation_mode: 'allowed' }])),
    },
  };
}

/** The launch switch that loads these extensions. One plain word: the supervisor splits the
 *  flags file on whitespace, and no extension directory holds a space or a comma. */
export const loadExtensionFlag = (ids: readonly string[]) => `--load-extension=${ids.map(extensionDir).join(',')}`;

/**
 * The in-guest step, run as root by node: argv is the root, the policy file, the policy JSON, the
 * flags file, the flags to start from when there is none yet, the switch, then `<bex id>=<bundle>`
 * pairs. Unpacks each PTX1 bundle (extensions.ts packFiles) into root/<id>/ afresh, checking every
 * name again (no absolute path, no `..`); writes the policy through a temporary file; replaces any
 * --load-extension= in the flags with the switch; deletes the bundles. Prints one JSON line.
 */
export const INSTALL_JS = `const fs=require('fs'),path=require('path'),z=require('zlib');
const [root,pfile,policy,ffile,base,flag,...pairs]=process.argv.slice(1);
try{
if(fs.existsSync(root)&&fs.lstatSync(root).isSymbolicLink())fs.unlinkSync(root);
fs.mkdirSync(root,{recursive:true,mode:0o755});fs.chmodSync(root,0o755);
let files=0;
for(const pair of pairs){const i=pair.indexOf('='),id=pair.slice(0,i),bundle=pair.slice(i+1);
if(!/^bex_[0-9A-Z]{26}$/.test(id))throw new Error('bad extension id');
const dest=path.join(root,id);fs.rmSync(dest,{recursive:true,force:true});fs.mkdirSync(dest,{mode:0o755});
const b=z.gunzipSync(fs.readFileSync(bundle));if(b.toString('latin1',0,4)!=='PTX1')throw new Error('not a PTX1 bundle');
let o=4;while(o<b.length){const n=b.readUInt16LE(o);o+=2;const name=b.toString('utf8',o,o+n);o+=n;const s=b.readUInt32LE(o);o+=4;
if(!name||name.startsWith('/')||name.includes('\\\\')||name.split('/').some((p)=>p===''||p==='.'||p==='..'))throw new Error('bad file name');
const f=path.join(dest,name);if(!f.startsWith(dest+'/'))throw new Error('bad file name');
fs.mkdirSync(path.dirname(f),{recursive:true,mode:0o755});fs.writeFileSync(f,b.subarray(o,o+s),{mode:0o644});o+=s;files++}
fs.rmSync(bundle,{force:true})}
fs.mkdirSync(path.dirname(pfile),{recursive:true});fs.writeFileSync(pfile+'.new',policy,{mode:0o644});fs.renameSync(pfile+'.new',pfile);
const cur=fs.existsSync(ffile)?fs.readFileSync(ffile,'utf8'):base;
const words=cur.split(/\\s+/).filter((w)=>w&&!w.startsWith('--load-extension='));words.push(flag);
fs.writeFileSync(ffile+'.new',words.join(' ')+'\\n',{mode:0o644});fs.renameSync(ffile+'.new',ffile);
console.log(JSON.stringify({ok:true,files}))}catch(e){console.log(JSON.stringify({ok:false,error:String(e&&e.message||e).slice(0,300)}))}`;

/** The argv of the in-guest step. */
export function installCmd(exts: ReadonlyArray<{ id: string; chrome_id: string }>, bundles: readonly string[], baseFlags: readonly string[], opts: { restricted?: boolean } = {}): string[] {
  return ['node', '-e', INSTALL_JS, EXTENSION_ROOT, EXTENSION_POLICY_FILE, JSON.stringify(extensionPolicy(exts.map((e) => e.chrome_id), opts)),
    `${LAUNCH_DIR}/flags`, baseFlags.join(' '), loadExtensionFlag(exts.map((e) => e.id)), ...exts.map((e, i) => `${e.id}=${bundles[i]}`)];
}

/**
 * After the restart: whether Chromium loaded each extension, asked over its own DevTools port in
 * the guest (Extensions.getExtensions on the browser target). argv: the port, the seconds to wait,
 * then the chrome IDs. Polls until every ID is loaded and enabled (the Chromium that was killed
 * may still answer at first), or the time is up; then says which are missing and the last
 * extension lines of Chromium's log, where it says why. Prints one JSON line.
 */
export const VERIFY_JS = `const [port, wait, ...ids] = process.argv.slice(1), end = Date.now() + Number(wait) * 1000, fs = require('fs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ask = async () => {
  const v = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  return await new Promise((res, rej) => {
    const t = setTimeout(() => { try { ws.close(); } catch {} rej(new Error('no answer')); }, 3000);
    ws.onerror = () => { clearTimeout(t); rej(new Error('no connection')); };
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Extensions.getExtensions' }));
    ws.onmessage = (m) => { clearTimeout(t); try { ws.close(); } catch {} const x = JSON.parse(m.data); x.error ? rej(new Error(x.error.message)) : res(x.result.extensions || []); };
  });
};
(async () => {
  let got = [], why = 'Chromium did not answer';
  while (Date.now() < end) {
    try { got = await ask(); why = ''; if (ids.every((id) => got.some((e) => e.id === id && e.enabled))) break; } catch (e) { why = String(e.message); }
    await sleep(250);
  }
  const missing = ids.filter((id) => !got.some((e) => e.id === id && e.enabled));
  let log = '';
  if (missing.length) { try { log = fs.readFileSync('/var/log/pt-app.log', 'utf8').slice(-65536).split('\\n').filter((l) => /extension/i.test(l)).slice(-3).join(' | ').slice(0, 600); } catch {} }
  console.log(JSON.stringify({ ok: !missing.length, missing, loaded: got.map((e) => e.id), why, log }));
})();`;

/** The argv of the check. */
export const verifyCmd = (chromeIds: readonly string[], waitS = 30): string[] =>
  ['node', '-e', VERIFY_JS, String(GUEST_DEVTOOLS_PORT), String(waitS), ...chromeIds];

/**
 * Put `exts` into a running browser's guest, restart Chromium on them, and check that it loaded
 * each. `baseFlags`: the launch flags Chromium was started with from the create's env, for when no
 * flags file exists yet (a quick managed proxy's switches, image.ts LAUNCH_FLAGS_ENV).
 * `restricted`: the browser has restricted CDP (the policy also blocks extension pages). Throws
 * with the guest's reason, Chromium's when it rejected one.
 */
export async function installExtensions(
  sandboxId: string, exts: readonly AttachedExtension[], baseFlags: readonly string[] = [], opts: { restricted?: boolean } = {},
): Promise<void> {
  const bundles = exts.map((e) => `/tmp/pt-ext-${e.id}-${ulid()}.ptx`);
  try {
    // The bundle is gzipped already: written as it is stored.
    for (const [i, e] of exts.entries()) await writeFile(sandboxId, bundles[i]!, e.bundle, 0o600, STEP_TIMEOUT_MS);
    const r = await execInvm(sandboxId, installCmd(exts, bundles, baseFlags, opts), STEP_TIMEOUT_MS);
    const line = (r.stdout ?? '').trim().split('\n').pop() ?? '';
    let answer: { ok?: boolean; error?: string } = {};
    try { answer = JSON.parse(line); } catch { /* not the script's */ }
    if (answer.ok !== true) throw new Error(answer.error ?? `the install step exited ${r.exit_code ?? 'without a status'}`);
  } catch (e) {
    for (const b of bundles) await deletePath(sandboxId, b).catch(() => {});
    throw e;
  }
  await execInvm(sandboxId, RESTART_CHROMIUM_CMD, 15_000);
  const v = await execInvm(sandboxId, verifyCmd(exts.map((e) => e.chrome_id)), STEP_TIMEOUT_MS);
  let seen: { ok?: boolean; missing?: string[]; why?: string; log?: string } = {};
  try { seen = JSON.parse((v.stdout ?? '').trim().split('\n').pop() ?? ''); } catch { /* not the check's */ }
  if (seen.ok !== true) {
    const names = (seen.missing ?? exts.map((e) => e.chrome_id)).map((cid) => exts.find((e) => e.chrome_id === cid)?.id ?? cid);
    throw new Error(`Chromium did not load ${names.join(', ')}${seen.log ? ` (its log: ${seen.log})` : seen.why ? ` (${seen.why})` : ''}`);
  }
}
