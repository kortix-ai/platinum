// The guest half of recording, pure (recordingGuest.ts, guest/recorder.cjs's helpers): the
// guest's meta.json is read only within bounds, the hold commands pass every value as an argument,
// and the recorder's Matroska and MP4 box helpers do what ffmpeg and the chunker rely on.

import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseMeta, holdCmd, releaseCmd, stageReadCmd, GUEST_ID_RE, REC_JS, REC_DIR, REC_UID, CTL_DIR, HOLDS_DIR, STAGE_DIR, MAX_CHUNK_BYTES,
  PREPARE_DIR_CMD, recorderConfig, RECORDER_DEFAULTS, RELEASE_PAUSE_HOLD_CMD,
} from './recordingGuest';
import { BROWSER_TEMPLATE_BUILD } from './image';
import { randomBytes } from 'node:crypto';

const rec = createRequire(import.meta.url)('./guest/recorder.cjs');
const now = Date.now();
const id = `${now}-ab12`;

test('meta.json: read only with every value bounded, and only for the directory that holds it', () => {
  const good = { v: 1, id, at: now + 5, started_at: now, ended_at: now + 9, end_reason: 'paused', width: 1280, height: 720, chunks: 3, bytes: 1234 };
  expect(parseMeta(JSON.stringify(good), id)).toEqual({ id, at: now + 5, started_at: now, ended_at: now + 9, end_reason: 'paused', width: 1280, height: 720, chunks: 3, bytes: 1234 });
  expect(parseMeta(JSON.stringify({ ...good, ended_at: null }), id)?.ended_at).toBeNull();
  expect(parseMeta(JSON.stringify(good), `${now}-zz99`)).toBeNull();
  for (const bad of [{ started_at: 5 }, { started_at: 'x' }, { chunks: -1 }, { chunks: 1.5 }, { bytes: 2 ** 60 }, { ended_at: 'soon' }, { ended_at: 1e20 }]) {
    expect(parseMeta(JSON.stringify({ ...good, ...bad }), id)).toBeNull();
  }
  expect(parseMeta('not json', id)).toBeNull();
  expect(parseMeta(JSON.stringify({ ...good, width: 1e9 }), id)?.width).toBeNull();
  expect(parseMeta(JSON.stringify({ ...good, end_reason: 'x'.repeat(500) }), id)?.end_reason?.length).toBe(32);
  expect(GUEST_ID_RE.test(id)).toBe(true);
  expect(GUEST_ID_RE.test('../etc')).toBe(false);
});

test('a hold names its nonce and reason as arguments, never in the script; a bad nonce is refused', () => {
  const cmd = holdCmd({ until: now + 1000, reason: 'handoff', nonce: 'hnd_01ABC' }, 5);
  expect(cmd.slice(0, 2)).toEqual(['sh', '-c']);
  expect(cmd[2]).not.toContain('hnd_01ABC');
  expect(cmd.slice(3)).toEqual(['recording-hold', '/var/lib/pt-browser-launch/rec.js', String(now + 1000), 'handoff', 'hnd_01ABC', HOLDS_DIR, '/var/lib/pt-recorder/held']);
  expect(() => holdCmd({ until: now, reason: 'handoff', nonce: 'a"; rm -rf /' }, 5)).toThrow();
  expect(() => releaseCmd('$(id)')).toThrow();
  expect(releaseCmd('p01X').slice(3)).toEqual(['recording-release', 'p01X', HOLDS_DIR]);
  // Holds live in root's directory, never in the recorder's.
  expect(HOLDS_DIR.startsWith(`${CTL_DIR}/`)).toBe(true);
  expect(HOLDS_DIR.startsWith('/var/lib/pt-recorder/')).toBe(false);
});

/** A guest command run here, its guest paths moved under `root` (the recorder file "installed"). */
function runHere(cmd: string[], root: string) {
  const map: Record<string, string> = { '/var/lib/pt-browser-launch/rec.js': join(root, 'rec.js'), [HOLDS_DIR]: join(root, 'holds'), '/var/lib/pt-recorder/held': join(root, 'held') };
  return Bun.spawnSync(cmd.map((a) => map[a] ?? a)).exitCode;
}
function guestTree() {
  const root = mkdtempSync(join(tmpdir(), 'rec-holds-'));
  for (const d of ['holds', 'held']) mkdirSync(join(root, d));
  writeFileSync(join(root, 'rec.js'), '// installed');
  return root;
}

test('every hold is a file of its own: a pause\'s beside a handoff\'s, released one by one; only a pause\'s names the boot', () => {
  const root = guestTree();
  // Acknowledged at once (the recorder's part, played here), so each command returns 0.
  writeFileSync(join(root, 'held', 'hnd_1'), '1'); writeFileSync(join(root, 'held', 'p01pause'), '1');
  expect(runHere(holdCmd({ until: now + 600_000, reason: 'handoff', nonce: 'hnd_1' }, 1), root)).toBe(0);
  expect(runHere(holdCmd({ until: now + 120_000, reason: 'paused', nonce: 'p01pause' }, 1), root)).toBe(0);
  expect(readdirSync(join(root, 'holds')).sort()).toEqual(['hnd_1.json', 'p01pause.json']);
  const handoff = JSON.parse(readFileSync(join(root, 'holds', 'hnd_1.json'), 'utf8'));
  const pause = JSON.parse(readFileSync(join(root, 'holds', 'p01pause.json'), 'utf8'));
  expect(handoff).toEqual({ until: now + 600_000, reason: 'handoff', nonce: 'hnd_1', boot: '' });
  expect(pause.boot).toBe(readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim());
  // A failed pause releases its own hold only; a resume releases pauses' and deletes' only.
  expect(runHere(releaseCmd('p01pause'), root)).toBe(0);
  expect(readdirSync(join(root, 'holds'))).toEqual(['hnd_1.json']);
  expect(runHere(holdCmd({ until: now + 120_000, reason: 'paused', nonce: 'p01pause' }, 1), root)).toBe(0);
  expect(runHere(holdCmd({ until: now + 120_000, reason: 'deleted', nonce: 'p01del' }, 0.2), root)).toBe(1);
  expect(runHere(RELEASE_PAUSE_HOLD_CMD, root)).toBe(0);
  expect(readdirSync(join(root, 'holds'))).toEqual(['hnd_1.json']);
  // Not installed: nothing is written, and the caller is told (2).
  rmSync(join(root, 'rec.js'));
  expect(runHere(holdCmd({ until: now + 120_000, reason: 'paused', nonce: 'p02' }, 0.2), root)).toBe(2);
  expect(readdirSync(join(root, 'holds'))).toEqual(['hnd_1.json']);
  rmSync(root, { recursive: true, force: true });
});

test('a file of the recorder\'s is read without following a link or blocking, regular files only, at most its cap and a byte, under a kill timer', () => {
  expect(() => stageReadCmd('/etc/shadow', `${STAGE_DIR}/x`, 10)).toThrow();
  expect(() => stageReadCmd(`${REC_DIR}/../etc/shadow`, `${STAGE_DIR}/x`, 10)).toThrow();
  expect(() => stageReadCmd(`${REC_DIR}/a/000000.m4s`, '/tmp/x', 10)).toThrow();
  const cmd = stageReadCmd(`${REC_DIR}/a/000000.m4s`, `${STAGE_DIR}/x`, MAX_CHUNK_BYTES, 3.7);
  expect(cmd[2]).toContain(`timeout -s KILL 3 setpriv --reuid=${REC_UID} --regid=${REC_UID} --clear-groups -- `);
  // Here as this user (setpriv needs root), under an outer 4 s kill: the same read.
  const root = mkdtempSync(join(tmpdir(), 'rec-stage-'));
  const local = (file: string, max: number) => {
    const c = stageReadCmd(`${REC_DIR}/x`, `${STAGE_DIR}/y`, max);
    const out = join(root, `out-${randomBytes(4).toString('hex')}`);
    const t0 = performance.now();
    const r = Bun.spawnSync(['timeout', '-s', 'KILL', '4', 'sh', '-c', c[2]!.replace(/setpriv .*? -- /, ''), c[3]!, file, out, ...c.slice(6)]);
    return { code: r.exitCode, ms: performance.now() - t0, bytes: existsSync(out) ? readFileSync(out) : Buffer.alloc(0) };
  };
  writeFileSync(join(root, 'chunk'), randomBytes(200_000));
  symlinkSync(join(root, 'chunk'), join(root, 'link'));
  const ok = local(join(root, 'chunk'), MAX_CHUNK_BYTES);
  expect(ok.code).toBe(0);
  expect(ok.bytes.equals(readFileSync(join(root, 'chunk')))).toBe(true);
  expect(local(join(root, 'link'), MAX_CHUNK_BYTES).code).toBe(2);
  // At most the cap and one byte: too large is seen, and an endless file stops there.
  expect(local(join(root, 'chunk'), 100_000).bytes.length).toBe(100_001);
  // A FIFO, with no writer and with one holding it open, and a device: refused at once, never waited on.
  Bun.spawnSync(['mkfifo', join(root, 'fifo')]);
  const bare = local(join(root, 'fifo'), MAX_CHUNK_BYTES);
  const writer = Bun.spawn(['sh', '-c', `exec 3>"${join(root, 'fifo')}"; sleep 10`]);
  const held = local(join(root, 'fifo'), MAX_CHUNK_BYTES);
  writer.kill(9);
  const dev = local('/dev/zero', MAX_CHUNK_BYTES);
  console.log(`[recording read] fifo ${bare.code} in ${Math.round(bare.ms)} ms, fifo with a writer ${held.code} in ${Math.round(held.ms)} ms, /dev/zero ${dev.code} in ${Math.round(dev.ms)} ms`);
  for (const r of [bare, held, dev]) { expect(r.code).toBe(3); expect(r.ms).toBeLessThan(2000); expect(r.bytes.length).toBe(0); }
  rmSync(root, { recursive: true, force: true });
});

test('the recorder ships as written and takes its settings from one JSON file', () => {
  // Frames are screenshots of the viewport as drawn. Never a screencast (it copies every frame a page
  // draws: an animating page lost a third of its frame rate on the guest), never a clip or any
  // emulation (a page can see those change), never anything that reaches the page's own world:
  // the one script it evaluates (document.visibilityState) runs in an isolated world of its own.
  const sent = [...REC_JS.matchAll(/send\('([A-Za-z]+\.[A-Za-z]+)'/g)].map((m) => m[1]).sort();
  expect([...new Set(sent)]).toEqual(['Page.captureScreenshot', 'Page.createIsolatedWorld', 'Runtime.evaluate', 'Target.attachToTarget', 'Target.detachFromTarget', 'Target.getTargets', 'Target.setDiscoverTargets']);
  const code = REC_JS.split('\n').filter((l) => !l.trimStart().startsWith('//') && !l.trimStart().startsWith('*')).join('\n');
  for (const never of ['startScreencast', 'Emulation.', 'clip:', 'Runtime.enable', 'Runtime.callFunctionOn', 'Debugger.', 'DOM.', 'Page.enable', 'addScriptToEvaluate', 'bringToFront', 'activateTarget']) expect(code).not.toContain(never);
  const evaluates = [...code.matchAll(/send\('Runtime\.evaluate', \{([^}]*)\}/g)].map((m) => m[1]!);
  // Its world has a fixed name agent tooling can recognise (a page never sees it).
  expect(code).toContain("send('Page.createIsolatedWorld', { frameId: tab.id, worldName: 'pt-recorder' }");
  expect(evaluates).toEqual([" expression: 'document.visibilityState', contextId: tab.ctx, returnByValue: true, silent: true "]);
  expect(JSON.parse(recorderConfig(RECORDER_DEFAULTS))).toEqual({ dir: '/var/lib/pt-recorder', holdsDir: HOLDS_DIR, ...RECORDER_DEFAULTS });
  expect(JSON.parse(recorderConfig(RECORDER_DEFAULTS, true))).toMatchObject({ restricted: true, filterFile: '/var/lib/pt-browser-launch/cdp-filter.cjs' });
  // The recorder's own user, not `nobody` (the proxy forwarder's), in the template that runs it.
  expect(BROWSER_TEMPLATE_BUILD.entrypoint.includes(`setpriv --reuid=${REC_UID} --regid=${REC_UID} --clear-groups -- nice -n 10 node `)).toBe(true);
  expect(BROWSER_TEMPLATE_BUILD.entrypoint.includes('--reuid=nobody --regid=nogroup --clear-groups -- nice')).toBe(false);
  expect(PREPARE_DIR_CMD[2]).toContain(`chown -h ${REC_UID}:${REC_UID} /var/lib/pt-recorder`);
  expect(PREPARE_DIR_CMD[2]).toContain(`chown -h root:root ${CTL_DIR} ${HOLDS_DIR} ${STAGE_DIR}`);
});

test('a private browser context (pt-private-contexts-v1) is one named in its directory, ever; an unreadable name counts', () => {
  // The directory saved logins' component names its contexts in (browsers/credentialGuest.ts on #4077).
  expect(REC_JS).toContain("privateDir: '/var/lib/pt-browser-launch/private-contexts',");
  const dir = mkdtempSync(join(tmpdir(), 'pt-rec-private-'));
  try {
    const a = randomBytes(16).toString('hex').toUpperCase(), b = randomBytes(16).toString('hex').toUpperCase();
    expect(rec.privateContext(a, dir)).toBe(false);
    writeFileSync(join(dir, a), '');
    expect(rec.privateContext(a, dir)).toBe(true);
    // The login removes its name when it ends; a context seen named stays private.
    rmSync(join(dir, a));
    expect(rec.privateContext(a, dir)).toBe(true);
    expect(rec.privateContext(b, dir)).toBe(false);
    // No directory (no saved logins on this image): nothing is private. Not a Chromium id: no file is asked.
    expect(rec.privateContext(b, join(dir, 'none'))).toBe(false);
    for (const bad of ['', '../../etc/passwd', 'zz'.repeat(16), undefined, 42]) expect(rec.privateContext(bad, dir)).toBe(false);
    // A name that cannot be read is private: the recorder skips the tab rather than risk a login.
    if (process.getuid?.() !== 0) {
      const locked = join(dir, 'locked');
      mkdirSync(locked, { mode: 0o000 });
      expect(rec.privateContext(b, locked)).toBe(true);
    }
  } finally {
    try { chmodSync(join(dir, 'locked'), 0o700); } catch { /* not made */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the capture interval carries up to a fifth of it at random either way', () => {
  expect(rec.jittered(1000, 0)).toBe(800);
  expect(rec.jittered(1000, 1)).toBe(1200);
  expect(rec.jittered(1000, 0.5)).toBe(1000);
  const seen = new Set(Array.from({ length: 200 }, () => rec.jittered(200)));
  expect(Math.min(...seen)).toBeGreaterThanOrEqual(160);
  expect(Math.max(...seen)).toBeLessThanOrEqual(240);
  expect(seen.size).toBeGreaterThan(20);
});

test('Matroska: sizes as EBML varints, and one block per frame with its time and the keyframe flag', () => {
  expect([...rec.vint(0)]).toEqual([0x80]);
  expect([...rec.vint(126)]).toEqual([0xfe]);
  expect([...rec.vint(127)]).toEqual([0x40, 0x7f]);
  expect([...rec.vint(300)]).toEqual([0x41, 0x2c]);
  const block = rec.mkvBlock(1234, Buffer.from([1, 2, 3]));
  // SimpleBlock id, size 7, track 1, time 1234 (0x04d2), keyframe, the frame.
  expect([...block]).toEqual([0xa3, 0x87, 0x81, 0x04, 0xd2, 0x80, 1, 2, 3]);
  const head = rec.mkvHeader(1280, 720);
  expect(head.subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  expect(head.includes(Buffer.from('V_MJPEG'))).toBe(true);
});

test('a JPEG\'s size comes from its frame header', () => {
  // SOI, APP0 (16 bytes), SOF0 with height 720 and width 1280.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0), 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  expect(rec.jpegSize(jpeg)).toEqual({ width: 1280, height: 720 });
  expect(rec.jpegSize(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))).toBeNull();
});

test('whole MP4 boxes: a chunk is cut only after a whole fragment, and a torn box is never kept', () => {
  const box = (type: string, n: number) => { const b = Buffer.alloc(8 + n); b.writeUInt32BE(8 + n, 0); b.write(type, 4, 'latin1'); return b; };
  const stream = Buffer.concat([box('ftyp', 4), box('moov', 20), box('moof', 10), box('mdat', 100), box('moof', 10), box('mdat', 50)]);
  const toFirstFragment = 12 + 28 + 18 + 108;
  expect(rec.wholeBoxes(stream, true)).toBe(stream.length);
  expect(rec.wholeBoxes(stream.subarray(0, stream.length - 1), true)).toBe(toFirstFragment);
  expect(rec.wholeBoxes(stream.subarray(0, stream.length - 1), false)).toBe(toFirstFragment + 18);
  expect(rec.wholeBoxes(stream.subarray(0, 30), true)).toBe(0);
  // A size field smaller than a box header ends the walk.
  const bad = Buffer.from(stream); bad.writeUInt32BE(3, 12 + 28);
  expect(rec.wholeBoxes(bad, true)).toBe(0);
});

test('a resume removes a pause\'s hold, never a handoff\'s; the directory is an argument', () => {
  expect(RELEASE_PAUSE_HOLD_CMD.slice(3)).toEqual(['recording-resume', HOLDS_DIR]);
  const root = guestTree();
  const left = (reason: string) => {
    writeFileSync(join(root, 'holds', 'n1.json'), JSON.stringify({ until: now + 60_000, reason, nonce: 'n1', boot: 'b' }));
    expect(runHere(RELEASE_PAUSE_HOLD_CMD, root)).toBe(0);
    return existsSync(join(root, 'holds', 'n1.json'));
  };
  expect({ paused: left('paused'), deleted: left('deleted'), handoff: left('handoff') }).toEqual({ paused: false, deleted: false, handoff: true });
  rmSync(join(root, 'holds', 'n1.json'), { force: true });
  expect(runHere(RELEASE_PAUSE_HOLD_CMD, root)).toBe(0);
  rmSync(root, { recursive: true, force: true });
});

test('a pause that kept memory: a wall clock stepped away from the monotonic one ends the recording where the guest stopped', () => {
  const limit = 5000;
  // 250 ms later on both clocks, or an event loop stalled 30 s (both moved): no step.
  expect(rec.stepOf(now, 1000, now + 250, 1250, limit)).toBe(0);
  expect(rec.stepOf(now, 1000, now + 30_000, 31_000, limit)).toBe(0);
  // Frozen for an hour and stepped forward on resume: the time the guest had reached before it.
  expect(rec.stepOf(now, 1000, now + 3_600_000 + 400, 1400, limit)).toBe(now + 400);
  // Stepped back as far, the same; a slew of a second or two is not a step.
  expect(rec.stepOf(now, 1000, now - 60_000, 1100, limit)).toBe(now + 100);
  expect(rec.stepOf(now, 1000, now + 2250, 1250, limit)).toBe(0);
  expect(REC_JS).toContain('checkClock();');
});
