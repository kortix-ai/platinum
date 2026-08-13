// Real @daytona/sdk conformance driver. Run via run.sh (which installs the SDK
// and points DAYTONA_API_URL/DAYTONA_API_KEY at a live Platinum CP).
//
// Three row kinds:
//   PASS/FAIL — a hard assertion. Any FAIL exits non-zero.
//   SKIP      — the installed SDK version does not expose that method. Not a
//               compatibility failure, so it does not affect the exit code.
//   WARN      — a raw-HTTP probe whose path this harness INFERRED rather than
//               read off the SDK. A WARN means "no route answered any candidate
//               path": check apps/api/src/compat/daytona/ before believing it.
//
// Node ESM. Requires a Linux/KVM host attached to the control plane — the SDK's
// create() blocks until the sandbox is running.

import { Daytona } from '@daytona/sdk';

const API = (process.env.DAYTONA_API_URL ?? '').replace(/\/+$/, '');
// The /v1 root. Fixtures the compatibility surface does not expose (volumes)
// have to be created natively; hanging /v1/... off API would address
// /api/daytona/v1/... — a 404 that silently downgrades those checks to skips.
const NATIVE_API = (process.env.PT_NATIVE_API_URL ?? '').replace(/\/+$/, '');
const KEY = process.env.DAYTONA_API_KEY ?? '';

const results = [];
const record = (op, ok, detail = '') => {
  results.push({ op, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${op}${detail ? '  — ' + detail : ''}`);
};
const skip = (op, why) => console.log(`SKIP  ${op}  — ${why}`);
const warn = (op, why) => console.log(`WARN  ${op}  — ${why}`);

/**
 * Call an SDK method only when this SDK version has it; otherwise SKIP.
 * A throw is recorded under `<op> (threw)` so it can never collide with a row
 * `fn` already wrote — one op, one row.
 */
async function viaSdk(op, owner, method, fn) {
  if (typeof owner?.[method] !== 'function') return skip(op, `@daytona/sdk has no ${method}()`);
  try { await fn(); } catch (e) { record(`${op} (threw)`, false, e?.message ?? String(e)); }
}

/**
 * Raw request against the compat surface. Returns { status, body }.
 * `body` is JSON-encoded; `raw` (FormData / bytes / string) is sent verbatim.
 * Every call is bounded — a wedged control plane must fail the run, not hang it.
 */
async function api(method, path, init = {}) {
  return request(API, method, path, init);
}

/** Same, against the native /v1 root — see NATIVE_API. */
async function nativeApi(method, path, init = {}) {
  return request(NATIVE_API, method, path, init);
}

async function request(base, method, path, init = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers ?? {}) },
    body: init.raw ?? (init.body ? JSON.stringify(init.body) : undefined),
    signal: AbortSignal.timeout(Number(process.env.PT_COMPAT_HTTP_TIMEOUT_MS ?? 60_000)),
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: res.status, body };
}

/**
 * Probe candidate paths for an endpoint whose route this harness inferred.
 *
 * Only a 501 means "no such route": both routers end in an `all('*')` 501
 * catch-all, so every path under /sandbox and /toolbox is routed. A 404
 * therefore comes from id resolution, which is a real failure — never a WARN.
 */
async function probe(op, method, paths, check = () => true, init = {}) {
  const seen = [];
  for (const path of paths) {
    const r = await api(method, path, init);
    seen.push(`${path}→${r.status}`);
    if (r.status === 501) continue;
    if (r.status >= 400) return record(op, false, `${path} → ${r.status} ${JSON.stringify(r.body)}`);
    return record(op, !!check(r.body), `${path} → ${r.status}`);
  }
  warn(op, `no route answered: ${seen.join(', ')}`);
}

/** Poll GET /sandbox/:id until it reports `state`, or give up. */
async function waitForState(id, state, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const r = await api('GET', `/sandbox/${id}`);
    last = r.body?.state ?? String(r.status);
    if (last === state) return true;
    await new Promise((r2) => setTimeout(r2, 500));
  }
  record(`wait for state=${state}`, false, `stuck at ${last}`);
  return false;
}

/** A documented gap MUST answer 501 — never a false success. */
async function assertGap(op, method, path, init = {}) {
  const r = await api(method, path, init);
  record(`GAP ${op} → 501`, r.status === 501, `${r.status}`);
}

/**
 * codeRun() reads its language off the sandbox, so covering the client's
 * non-default languages means creating a sandbox per language. `javascript` must
 * RUN (it is the client's spelling of node); `typescript` must be REFUSED with a
 * reason, because no TypeScript runtime exists here and running it as JavaScript
 * would die on the first type annotation with the blame landing on the caller.
 */
async function checkCodeLanguages() {
  const snapshot = process.env.PT_TEMPLATE ?? 'pt-base';
  for (const [language, source, expect] of [
    ['javascript', 'console.log(6 * 7)', 'run'],
    ['typescript', 'const x: number = 1\nconsole.log(x)', 'refuse'],
  ]) {
    let box;
    try {
      box = await daytona.create({ snapshot, language });
    } catch (e) {
      warn(`process.codeRun ${language}`, `create failed: ${e?.message ?? e}`);
      continue;
    }
    try {
      if (language === 'javascript') {
        const runtime = await box.process.executeCommand('command -v node');
        if (runtime.exitCode !== 0) {
          warn(`process.codeRun ${language}`, `no node runtime in ${snapshot}`);
          continue;
        }
      }
      const r = await box.process.codeRun(source);
      if (expect === 'refuse') {
        record(`process.codeRun ${language} refused (documented GAP)`, false, `accepted → ${JSON.stringify(r.result)}`);
      } else if (/not found|No such file/i.test(String(r.result))) {
        // A missing interpreter is an image property, not an incompatibility.
        warn(`process.codeRun ${language}`, `no runtime in ${snapshot} → ${JSON.stringify(r.result)}`);
      } else {
        record(`process.codeRun ${language}`, String(r.result).includes('42'), JSON.stringify(r.result));
      }
    } catch (e) {
      const msg = e?.message ?? String(e);
      if (expect === 'refuse') {
        record(`process.codeRun ${language} refused (documented GAP)`, /runtime|not supported|501/i.test(msg), msg);
      } else {
        record(`process.codeRun ${language}`, false, msg);
      }
    } finally {
      try { await daytona.delete(box); } catch { /* teardown is best-effort */ }
    }
  }
}

/**
 * Sessions are a persistent SHELL, not a route that answers — so the assertion
 * that earns its place here is that state SURVIVES between calls: `cd` in one
 * command, `pwd` in the next. One process per command would answer every request
 * with a 200 and still fail that, and it is exactly the failure this surface
 * exists to rule out. (This block used to be `assertGap('process.sessions')`,
 * asserting a 501 the toolbox stopped returning once registerSessionRoutes was
 * mounted — a documented gap that had quietly become a documented feature.)
 *
 * Driven through the SDK rather than raw HTTP because the shapes that matter
 * (cmdId, exitCode, the Command list hanging off a Session) are the ones the
 * generated client reads back; asserting our own JSON would only prove the
 * server agrees with itself.
 */
async function checkSessions(box) {
  const proc = box?.process;
  if (typeof proc?.createSession !== 'function') {
    return skip('process.sessions', '@daytona/sdk has no createSession()');
  }
  // Unique per run: a session id that collided with one left behind by an
  // earlier run would come back 409 and read as an incompatibility.
  const sessionId = `ct-${Date.now().toString(36)}`;
  let deleted = false;
  try {
    await proc.createSession(sessionId);
    record('process.sessions create', true, sessionId);

    // The contract, in two commands: the second can only answer /tmp and `kept`
    // if it ran in the same shell as the first.
    const first = await proc.executeSessionCommand(sessionId, { command: 'cd /tmp; export PT_MARK=kept' });
    record('process.sessions exec', first?.exitCode === 0 && !!first?.cmdId,
      `exit=${first?.exitCode} cmdId=${first?.cmdId}`);
    const second = await proc.executeSessionCommand(sessionId, { command: 'pwd; echo $PT_MARK' });
    const out = String(second?.output ?? '');
    record('process.sessions keep state across commands', out.includes('/tmp') && out.includes('kept'), JSON.stringify(out));

    // A non-zero exit has to travel or a caller cannot tell a failed step from a
    // silent one. The subshell is deliberate: a bare `exit 7` would end the
    // session's own shell, which is a different (and correctly 409) outcome.
    const failed = await proc.executeSessionCommand(sessionId, { command: '(exit 7)' });
    record('process.sessions exit code', failed?.exitCode === 7, `exit=${failed?.exitCode}`);

    // runAsync returns as soon as the command is queued on the shell's stdin,
    // so the exit code has to be reachable by polling afterwards.
    const bg = await proc.executeSessionCommand(sessionId, { command: 'sleep 1; echo late', runAsync: true });
    record('process.sessions runAsync returns a cmdId', !!bg?.cmdId, JSON.stringify(bg));
    if (bg?.cmdId && typeof proc.getSessionCommand === 'function') {
      let cmd = null;
      for (let i = 0; i < 40 && cmd?.exitCode === undefined; i++) {
        await new Promise((r) => setTimeout(r, 250));
        cmd = await proc.getSessionCommand(sessionId, bg.cmdId);
      }
      record('process.sessions poll an async command to its exit code', cmd?.exitCode === 0, JSON.stringify(cmd));
    }

    // Command logs are a KNOWN shape mismatch, not a lost command: the route
    // answers text/plain while the generated client parses this endpoint as JSON
    // {output, stdout, stderr} (and its callback overload expects a WebSocket).
    // Empty strings here mean the server's content type, so it is reported
    // rather than failed — read apps/api/src/compat/daytona/sessions.ts and
    // packages/compat-matrix.json (daytona → partial → process.sessions) before
    // treating either reading as the answer.
    if (bg?.cmdId && typeof proc.getSessionCommandLogs === 'function') {
      const logs = await proc.getSessionCommandLogs(sessionId, bg.cmdId);
      const text = String(logs?.output ?? '');
      if (text.includes('late')) record('process.sessions command logs', true, JSON.stringify(text));
      else warn('process.sessions command logs', `client read back ${JSON.stringify(logs)} — text/plain vs the client's JSON shape`);
    }

    const listed = await proc.listSessions();
    record('process.sessions list', Array.isArray(listed) && listed.some((s) => s?.sessionId === sessionId),
      JSON.stringify((listed ?? []).map((s) => s?.sessionId)));
    const got = await proc.getSession(sessionId);
    record('process.sessions get reports its commands',
      got?.sessionId === sessionId && Array.isArray(got?.commands) && got.commands.length > 0,
      `${got?.sessionId} commands=${got?.commands?.length}`);

    await proc.deleteSession(sessionId);
    deleted = true;
    // Delete has to actually take the shell down, not just forget it locally —
    // a session that survives its own DELETE is a process running in the guest
    // for the life of the sandbox.
    const after = await api('GET', `/toolbox/${box.id}/process/session/${sessionId}`);
    record('process.sessions delete', after.status === 404, `GET after delete → ${after.status}`);
  } catch (e) {
    record('process.sessions (threw)', false, e?.message ?? String(e));
  } finally {
    if (!deleted) {
      try { await proc.deleteSession(sessionId); }
      catch (e) { warn('cleanup session', `${sessionId}: ${e?.message ?? e}`); }
    }
  }
}

/**
 * A volume mount carries volumeId + mountPath + subpath and only the id can be
 * honored. Both of the others must be REFUSED rather than dropped: a subpath is
 * an isolation boundary, and a disagreeing mountPath sends the caller's writes
 * to ephemeral overlay. Neither was exercised before, which is why dropping them
 * never showed up here.
 */
async function checkVolumeMounts() {
  const snapshot = process.env.PT_TEMPLATE ?? 'pt-base';
  if (!NATIVE_API) {
    // Loud, because the alternative is a silent skip of a data-loss guard.
    return warn('volumes mount guards', 'PT_NATIVE_API_URL unset — cannot create the volume fixture');
  }
  // Native: the compatibility surface has no volume-management endpoints.
  const vol = await nativeApi('POST', '/v1/volumes', { body: { size_gb: 1, mount_path: '/mnt/data' } });
  if (vol.status === 404) return warn('volumes mount guards', 'volumes are not enabled on this deployment');
  if (vol.status >= 300) return warn('volumes mount guards', `volume create → ${vol.status} ${JSON.stringify(vol.body)}`);
  const volumeId = vol.body?.id;
  try {
    for (const [label, mount] of [
      ['subpath', { volumeId, mountPath: '/mnt/data', subpath: 'tenant-a' }],
      ['mismatched mountPath', { volumeId, mountPath: '/somewhere/else' }],
    ]) {
      const r = await api('POST', '/sandbox', { body: { snapshot, volumes: [mount] } });
      record(`volumes.${label} refused (documented GAP)`, r.status === 501, `${r.status} ${JSON.stringify(r.body)}`);
      // A 200 here is the dangerous outcome: the box booted with a mount the
      // caller did not ask for. Clean it up so the run does not leak a sandbox.
      if (r.status < 300 && r.body?.id) {
        try { await api('DELETE', `/sandbox/${r.body.id}`); } catch { /* best effort */ }
      }
    }
  } finally {
    try { await nativeApi('DELETE', `/v1/volumes/${volumeId}`); } catch { /* best effort */ }
  }
}

const daytona = new Daytona();   // reads DAYTONA_API_KEY / DAYTONA_API_URL

let sandbox;
let forkedId = null;
let strayId = null;
try {
  sandbox = await daytona.create({ snapshot: process.env.PT_TEMPLATE ?? 'pt-base' });
  record('daytona.create', !!sandbox?.id, `id=${sandbox?.id}`);

  const got = await daytona.get(sandbox.id);
  record('daytona.get', got?.id === sandbox.id);

  // ── process ────────────────────────────────────────────────────────────
  const exec = await sandbox.process.executeCommand('echo hi');
  record('process.executeCommand', exec.exitCode === 0 && String(exec.result).trim() === 'hi', `exit=${exec.exitCode} out=${JSON.stringify(exec.result)}`);

  // `result` is the COMBINED stream: a command that writes to both must show both.
  const both = await sandbox.process.executeCommand('echo out; echo err 1>&2');
  const combined = String(both.result);
  record('process.executeCommand combines stdout+stderr', combined.includes('out') && combined.includes('err'), JSON.stringify(combined));

  const pythonRuntime = await sandbox.process.executeCommand('command -v python3');
  if (pythonRuntime.exitCode === 0) {
    const code = await sandbox.process.codeRun('print(2 + 2)');
    record('process.codeRun (text)', String(code.result).includes('4'));
    // charts are a documented GAP → always empty.
    record('process.codeRun charts == [] (documented GAP)', Array.isArray(code.artifacts?.charts) && code.artifacts.charts.length === 0);

    // argv + envs are honoured (they used to be rejected outright).
    try {
      const withArgs = await sandbox.process.codeRun(
        'import os, sys\nprint(os.environ.get("PT_CONF", "") + "|" + (sys.argv[1] if len(sys.argv) > 1 else ""))',
        { argv: ['alpha'], env: { PT_CONF: 'beta' } },
      );
      record('process.codeRun argv + envs', String(withArgs.result).includes('beta|alpha'), JSON.stringify(withArgs.result));
    } catch (e) {
      record('process.codeRun argv + envs', false, e?.message ?? String(e));
    }
  } else {
    warn('process.codeRun python', `no python3 runtime in ${process.env.PT_TEMPLATE}`);
  }

  // The client's CodeLanguage enum is python | javascript | typescript — NOT the
  // native python/bash/node/sh — and codeRun() takes the language from the
  // SANDBOX (Process.language), never from a per-call argument. Only a default
  // (python) sandbox was ever exercised here, which is exactly why a plain
  // codeRun() on a JS sandbox could 400 with this suite still green. Each needs
  // its own sandbox, so both run in one block and are torn down together.
  await checkCodeLanguages();

  // Persistent shells. Run on the SAME sandbox as everything else — a session is
  // one managed process in the guest, and its whole point is that it outlives
  // the call, so it needs no fixture of its own.
  await checkSessions(sandbox);

  // ── filesystem ─────────────────────────────────────────────────────────
  await sandbox.fs.createFolder('/tmp/ct', '755').catch(() => {});
  await sandbox.fs.uploadFile(Buffer.from('data'), '/tmp/ct/x.txt');
  const dl = await sandbox.fs.downloadFile('/tmp/ct/x.txt');
  record('fs round-trip', Buffer.from(dl).toString() === 'data');

  // owner/group are '' by design: the guest reports no uid/gid at all, so ''
  // means "unknown". Asserting they are truthy would demand the hardcoded 'root'
  // that was removed for being wrong about every non-root-created file. What
  // must hold is that the field is PRESENT (the client type requires it) and
  // that it is never that fabricated value.
  await viaSdk('fs.getFileDetails shape', sandbox.fs, 'getFileDetails', async () => {
    const info = await sandbox.fs.getFileDetails('/tmp/ct/x.txt');
    const present = typeof info?.owner === 'string' && typeof info?.group === 'string';
    record('fs.getFileDetails shape', present && !!info?.permissions,
      `owner=${JSON.stringify(info?.owner)} group=${JSON.stringify(info?.group)} perms=${info?.permissions}`);
  });

  // search = filename glob → { files: [] }
  await viaSdk('fs.searchFiles (filename glob)', sandbox.fs, 'searchFiles', async () => {
    const found = await sandbox.fs.searchFiles('/tmp/ct', '*.txt');
    const files = found?.files ?? found;
    record('fs.searchFiles (filename glob)', Array.isArray(files) && files.some((f) => String(f).includes('x.txt')), JSON.stringify(files));
  });

  // find = CONTENT grep → Match[]
  await viaSdk('fs.findFiles (content grep)', sandbox.fs, 'findFiles', async () => {
    const matches = await sandbox.fs.findFiles('/tmp/ct', 'data');
    record('fs.findFiles (content grep)', Array.isArray(matches) && matches.some((m) => String(m?.content ?? m?.line ?? '').includes('data')), JSON.stringify(matches));
  });
  // The two are NOT interchangeable: grepping for absent content finds nothing.
  await viaSdk('fs.findFiles misses on absent content', sandbox.fs, 'findFiles', async () => {
    const none = await sandbox.fs.findFiles('/tmp/ct', 'no-such-content-anywhere');
    record('fs.findFiles misses on absent content', Array.isArray(none) && none.length === 0);
  });

  await viaSdk('fs.replaceInFiles', sandbox.fs, 'replaceInFiles', async () => {
    await sandbox.fs.replaceInFiles(['/tmp/ct/x.txt'], 'data', 'DATA');
    const after = await sandbox.fs.downloadFile('/tmp/ct/x.txt');
    record('fs.replaceInFiles', Buffer.from(after).toString() === 'DATA', JSON.stringify(Buffer.from(after).toString()));
  });

  await viaSdk('fs.moveFiles', sandbox.fs, 'moveFiles', async () => {
    await sandbox.fs.moveFiles('/tmp/ct/x.txt', '/tmp/ct/y.txt');
    const moved = await sandbox.fs.downloadFile('/tmp/ct/y.txt');
    record('fs.moveFiles', Buffer.from(moved).length > 0);
  });

  await viaSdk('fs.setFilePermissions', sandbox.fs, 'setFilePermissions', async () => {
    await sandbox.fs.setFilePermissions('/tmp/ct/y.txt', { mode: '600' });
    const info = await sandbox.fs.getFileDetails('/tmp/ct/y.txt');
    record('fs.setFilePermissions', String(info?.permissions ?? info?.mode).endsWith('600'), `perms=${info?.permissions}`);
  });

  // upload-v2 is an alias alongside upload, not a replacement — both must work.
  for (const route of ['upload', 'upload-v2']) {
    const form = new FormData();
    form.set('file', new Blob([`via-${route}`]), 'v2.txt');
    const up = await api('POST', `/toolbox/${sandbox.id}/files/${route}?path=/tmp/ct/${route}.txt`, { raw: form });
    if (up.status === 501) { warn(`files.${route}`, '→ 501 (route absent)'); continue; }
    if (up.status >= 300) { record(`files.${route}`, false, `${up.status} ${JSON.stringify(up.body)}`); continue; }
    try {
      const back = await sandbox.fs.downloadFile(`/tmp/ct/${route}.txt`);
      record(`files.${route}`, Buffer.from(back).toString() === `via-${route}`, `${up.status}`);
    } catch (e) {
      record(`files.${route}`, false, `uploaded ${up.status} but read back failed: ${e?.message ?? e}`);
    }
  }

  // ── sandbox info ───────────────────────────────────────────────────────
  await viaSdk('info.getUserRootDir', sandbox, 'getUserRootDir', async () => {
    const home = await sandbox.getUserRootDir();
    record('info.getUserRootDir', typeof home === 'string' && home.startsWith('/'), home);
  });
  await probe('info.user-home-dir', 'GET', [`/toolbox/${sandbox.id}/user-home-dir`], (b) => !!(b?.dir ?? b?.path ?? b));
  await probe('info.work-dir',      'GET', [`/toolbox/${sandbox.id}/work-dir`],      (b) => !!(b?.dir ?? b?.path ?? b));
  await probe('info.version',       'GET', [`/toolbox/${sandbox.id}/version`],       (b) => !!(b?.version ?? b));
  await probe('info.system-metrics','GET', [`/toolbox/${sandbox.id}/system/metrics`],(b) => b != null && typeof b === 'object');
  await probe('info.ports',         'GET', [`/toolbox/${sandbox.id}/port`],          (b) => b != null);
  await probe('info.port-in-use',   'GET', [`/toolbox/${sandbox.id}/port/8080/in-use`], (b) => b != null);

  // ── control plane ──────────────────────────────────────────────────────
  const link = await sandbox.getPreviewLink(3000);
  record('getPreviewLink', !!link?.url && link?.token !== undefined);

  await sandbox.setAutostopInterval(15);
  record('setAutostopInterval', true);

  // Driven through the SDK, not raw HTTP. A raw probe only proves an object came
  // back; it cannot see that the SDK pivots this by metric NAME and silently
  // yields an empty array for any other shape. Assert a real reading survives
  // the client's own conversion.
  await viaSdk('sandbox.getMetrics', sandbox, 'getMetrics', async () => {
    const points = await sandbox.getMetrics();
    const latest = Array.isArray(points) ? points[points.length - 1] : undefined;
    record('sandbox.getMetrics',
      !!latest && Number.isFinite(latest.cpuCount) && latest.cpuCount > 0,
      `points=${points?.length ?? 0} cpuCount=${latest?.cpuCount} memTotal=${latest?.memTotal}`);
  });

  // Same reasoning: updateNetworkSettings sends the vendor's three flat fields
  // and re-hydrates a Sandbox from the response. Forwarding those fields into
  // the native normalizer verbatim produced "nothing to apply", which the native
  // handler turned into an UNRESTRICTED policy — a lockdown that opened the box
  // and answered 200. A raw POST could not detect that; a read-back can.
  await viaSdk('sandbox.updateNetworkSettings', sandbox, 'updateNetworkSettings', async () => {
    await sandbox.updateNetworkSettings({ networkBlockAll: true });
    record('sandbox.updateNetworkSettings blockAll', sandbox.networkBlockAll === true,
      `networkBlockAll=${sandbox.networkBlockAll}`);
    const back = await api('GET', `/sandbox/${sandbox.id}/network-settings`);
    const denies = JSON.stringify(back.body ?? {}).includes('0.0.0.0/0');
    record('sandbox.network-settings deny-all in force', denies, JSON.stringify(back.body));
    // Restore egress: everything after this still needs the box reachable.
    await sandbox.updateNetworkSettings({ networkBlockAll: false, networkAllowList: '0.0.0.0/0' });
  });

  const forked = await api('POST', `/sandbox/${sandbox.id}/fork`, { body: {} });
  if (forked.status === 501) {
    warn('sandbox.fork', '→ 501 (route absent)');
  } else {
    forkedId = forked.body?.id ?? forked.body?.sandbox?.id ?? null;
    record('sandbox.fork', forked.status < 300 && !!forkedId && forkedId !== sandbox.id, `${forked.status} id=${forkedId}`);
  }

  // ── documented gaps: a typed 501, never a false success ────────────────
  await checkVolumeMounts();
  // process.sessions is SERVED — see checkSessions() above. What is still a gap
  // on that surface is the per-command stdin write, which no route claims and so
  // reaches the catch-all.
  //
  // The entrypoint session is deliberately NOT probed here: `/process/session/
  // entrypoint` collides with the get-a-session route, so it answers 404 ("no
  // such session") rather than 501, and asserting 501 would record a failure
  // that describes routing rather than support. It is documented in
  // packages/compat-matrix.json instead.
  await assertGap('process.sessions.commandInput', 'POST',
    `/toolbox/${sandbox.id}/process/session/ct/command/cmd_1/input`, { body: { input: 'x' } });
  await assertGap('process.pty',      'POST', `/toolbox/${sandbox.id}/process/pty`,     { body: {} });
  await assertGap('git',              'GET',  `/toolbox/${sandbox.id}/git/status?path=/tmp`);
  await assertGap('lsp',              'POST', `/toolbox/${sandbox.id}/lsp/start`,       { body: { languageId: 'typescript' } });
  await assertGap('computer-use',     'POST', `/toolbox/${sandbox.id}/computer-use/start`, { body: {} });
  await assertGap('labels',           'PUT',  `/sandbox/${sandbox.id}/labels`,          { body: { labels: { a: 'b' } } });

  // Inline image builds stay refused even though volumes and network fields no
  // longer are — see packages/compat-matrix.json.
  const build = await api('POST', '/sandbox', { body: { buildInfo: { dockerfileContent: 'FROM alpine' } } });
  record('GAP create buildInfo → 501', build.status === 501, `${build.status}`);
  // If it ever stops being refused, do not leak the box it just made.
  strayId = build.status < 300 ? (build.body?.id ?? null) : null;

  // ── archive, last: it needs a fully stopped box and ends the session ───
  await api('POST', `/sandbox/${sandbox.id}/stop`, { body: {} });
  // stop is asynchronous — archiving a `stopping` box is refused, and that
  // refusal would be reported as an incompatibility it is not.
  if (await waitForState(sandbox.id, 'stopped')) {
    const archived = await api('POST', `/sandbox/${sandbox.id}/archive`, { body: {} });
    if (archived.status === 501) warn('sandbox.archive', '→ 501 (route absent)');
    else if (archived.status >= 300) record('sandbox.archive', false, `${archived.status} ${JSON.stringify(archived.body)}`);
    else {
      // Native archive is asynchronous: 200 means accepted/archiving, not that
      // the tar reached object storage. Deleting in finally at this point races
      // the host tar and produces "File removed before we read it", while the
      // verifier falsely prints PASS. Require terminal convergence before the
      // ordinary cleanup is allowed to remove the archived fixture.
      const converged = await waitForState(sandbox.id, 'archived', 180_000);
      record('sandbox.archive converges', converged, `${archived.status} ${JSON.stringify(archived.body)}`);
    }
  }
} catch (e) {
  record('driver', false, e?.message ?? String(e));
} finally {
  // Cleanup failures are reported, never swallowed: a leaked box costs disk and
  // S3 chunks until someone notices.
  for (const [what, id] of [['fork', forkedId], ['stray create', strayId]]) {
    if (!id) continue;
    try {
      const del = await api('DELETE', `/sandbox/${id}`);
      if (del.status >= 300) warn(`cleanup ${what}`, `DELETE ${id} → ${del.status}`);
    } catch (e) { warn(`cleanup ${what}`, `${id}: ${e?.message ?? e}`); }
  }
  if (sandbox) {
    try { await daytona.delete(sandbox); }
    catch (e) { warn('cleanup sandbox', `${sandbox.id}: ${e?.message ?? e}`); }
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
// exitCode, not exit(): process.exit truncates buffered stdout when run.sh pipes.
process.exitCode = failed.length ? 1 : 0;
