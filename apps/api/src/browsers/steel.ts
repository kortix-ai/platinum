// Every fact about the browser server we run, in one place: the upstream Steel
// image (Node API + headless Chromium, unmodified), how it is packaged as a
// template, how its sandbox is sized, and how we tell that Chromium is up.
// A rig finding that changes any of these is a change to this file only.

import { createHash } from 'node:crypto';

/** Upstream publishes only `latest`, so the pin is the digest (source read at v0.5.5-beta). */
const STEEL_IMAGE = 'ghcr.io/steel-dev/steel-browser-api@sha256:9ba1a6d6aa30c658cbeff2b3aa0ff2a2b5a0a423d41465b2d28bb157a6d6767a';

/** Steel's HTTP API and CDP WebSocket proxy. The only port ever exposed, and only privately. */
export const STEEL_PORT = 3000;

/** Inside the default org caps. */
export const STEEL_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;

/** Steel loads a session-recording extension into every headless browser. Its content
 *  script snapshots each page's whole DOM at load (images inlined) and posts it to the
 *  server, which nothing of ours reads: on a 2-CPU browser it held a heavy page's load
 *  event back about 2.5x and kept an extension process alive. */
const STEEL_RECORDER = '/app/api/extensions/recorder';

/** Per sandbox, so a change here needs no new template. The profile lives on the
 *  sandbox root disk so a pause keeps it (Steel's default is /tmp). CHROME_ARGS is
 *  Steel's documented hook for extra Chromium flags: media may autoplay with sound.
 *  FILTER_CHROME_ARGS drops launch flags by exact text (space separated): here the two
 *  that load the recorder. */
export const STEEL_ENV: Record<string, string> = {
  CHROME_USER_DATA_DIR: '/var/lib/platinum-browser/profile',
  CHROME_ARGS: '--autoplay-policy=no-user-gesture-required',
  FILTER_CHROME_ARGS: `--load-extension=${STEEL_RECORDER} --disable-extensions-except=${STEEL_RECORDER}`,
};

/** Steel's app log, which the guest init sends the entrypoint's output to. */
const APP_LOG = '/var/log/pt-app.log';

/**
 * What the template runs instead of Steel's own entrypoint: a supervisor around it.
 *
 * - Steel's entrypoint ends in `exec node`, and nothing restarts that server once it
 *   exits. Under memory pressure the guest's guard kills the biggest process, which
 *   can be the server itself: the browser then stays dead behind a live sandbox. Here
 *   it comes back within about a second. The loop is a `sh`, which the guard never picks.
 * - Chromium outlives a killed server and would keep port 9222 and the profile lock,
 *   so what is left of it is killed before each start. Open tabs are lost either way.
 * - A server or Chromium that is alive but no longer answers (stopped, wedged, held by
 *   the guard) never exits, so a watch beside each server asks what a client asks
 *   (cdpProbeJs: Browser.getVersion over a fresh WebSocket on port 3000) every
 *   WATCH_EVERY_S, and every second until a new server first answers, so a browser
 *   that wedges right after a start is caught too. Once it has answered (or
 *   WATCH_BOOT_S after the start, for a server that never comes up), WATCH_MISSES
 *   misses in a row (about 30 s without an answer) kill the server, and the loop
 *   restarts both as on an exit. Chromium answers Browser.getVersion on its browser
 *   target while a page is busy (a 45 s full-page capture answered every probe within
 *   3.2 s), so only a browser that stopped answering is restarted.
 * - Steel logs every page event at info and has no level knob in production. The log
 *   is reopened for append and copied aside, then truncated, past LOG_CAP_BYTES: at
 *   most two such files instead of one that grows until the disk is full.
 *
 * It runs from /app because Steel's script resolves its build relative to it, with
 * `--no-nginx`: that leaves out the DevTools listener on 9223. Nothing uses it, and
 * Chromium's own 9222 stays inside the guest, so port 3000 is the only way in.
 */
const LOG_CAP_BYTES = 16 * 1024 * 1024;
/** How often the guest asks while it waits. A refused local connect costs a few
 *  milliseconds, so this is cheap even while Steel's server is still booting. */
export const CDP_PROBE_POLL_MS = 100;
const WATCH_EVERY_S = 5;
const WATCH_ANSWER_MS = 5_000;
const WATCH_MISSES = 6;
/** As long as a create waits for Chromium (CDP_READY_TIMEOUT_MS). */
const WATCH_BOOT_S = 90;
export const STEEL_SUPERVISOR = `cd /app || exit 1
exec >>${APP_LOG} 2>&1
(while sleep 10; do
  [ "$(wc -c <${APP_LOG})" -gt ${LOG_CAP_BYTES} ] && cp ${APP_LOG} ${APP_LOG}.1 && : >${APP_LOG}
done) &
while :; do
  for d in /proc/[0-9]*; do
    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "\${d#/proc/}" 2>/dev/null;; esac
  done
  /app/api/entrypoint.sh --no-nginx &
  s=$!
  (up= n=0 t=$(date +%s)
  while kill -0 $s 2>/dev/null; do
    on=$up; [ $(($(date +%s) - t)) -ge ${WATCH_BOOT_S} ] && on=1
    if [ -n "$on" ]; then sleep ${WATCH_EVERY_S} & else sleep 1 & fi
    if node -e "${cdpProbeJs(0, WATCH_ANSWER_MS)}" >/dev/null 2>&1; then up=1 n=0; elif [ -n "$on" ]; then n=$((n + 1)); fi
    if [ $n -ge ${WATCH_MISSES} ]; then
      echo "[pt-browser] CDP on port ${STEEL_PORT} has not answered for ${WATCH_MISSES} checks in a row; restarting the browser server"
      kill -9 $s; exit
    fi
    wait $!
  done) &
  w=$!
  wait $s
  echo "[pt-browser] the browser server exited ($?); starting it again"
  kill $w 2>/dev/null
  sleep 1
done`;

/** The build writes an explicit entrypoint into the guest as `exec sh -c "<entrypoint>"`
 *  (infra/scripts/template-from-docker.sh), so the script goes in escaped for double quotes. */
export const forDoubleQuotes = (s: string) => s.replace(/[\\"$`]/g, '\\$&');

/** Everything that goes into the template. Any change to it is a new template (below). */
const STEEL_RECIPE = {
  image: STEEL_IMAGE,
  entrypoint: forDoubleQuotes(STEEL_SUPERVISOR),
  default_cpu: STEEL_SANDBOX.cpu,
  default_ram_mb: STEEL_SANDBOX.ram_mb,
  default_disk_gb: STEEL_SANDBOX.disk_gb,
  size_mb: 4096,
} as const;

/** Every browser template's name starts with this, whatever its recipe. */
export const STEEL_TEMPLATE_PREFIX = 'steel-browser-';

/** The global template, named from the pin and the recipe: an install already holding
 *  an older recipe's template builds this one rather than reusing the old one by name. */
export const STEEL_TEMPLATE = `${STEEL_TEMPLATE_PREFIX}${STEEL_IMAGE.split('@sha256:')[1].slice(0, 8)}-${
  createHash('sha256').update(JSON.stringify(STEEL_RECIPE)).digest('hex').slice(0, 8)}`;

/** Body for POST /v1/templates/from-image (global, admin only). */
export const STEEL_TEMPLATE_BUILD = { global: true, name: STEEL_TEMPLATE, ...STEEL_RECIPE } as const;

/** One look, no waiting: does a CDP client get through right now? What a read of a
 *  running browser asks the guest (browsers/service.ts checkedView). */
export function oneCdpProbe(): { cmd: string[]; timeoutMs: number } {
  return { cmd: cdpProbeCmd(1), timeoutMs: 1_000 + CDP_PROBE_EXEC_SLACK_MS };
}

/** The longest one probe exec waits inside the guest before answering "not yet". */
export const CDP_PROBE_WAIT_MS = 15_000;
/** Added to a probe's wait for its exec timeout: the exec round trip itself. */
export const CDP_PROBE_EXEC_SLACK_MS = 5_000;
/** Between probe execs that failed outright (the guest agent not answering yet). */
export const CDP_PROBE_INTERVAL_MS = 250;

/** What a client does, from inside the guest: a CDP WebSocket through Steel's port
 *  that asks Browser.getVersion. Chromium's own 9222 answers before Steel's proxy on
 *  STEEL_PORT has its target (Steel sets that only after its post-launch setup, and
 *  refuses upgrades until then), and Steel's /v1/health answers before Chromium is
 *  up, so neither is the readiness signal. One node process (the image always has
 *  node, with WebSocket built in) waits in the guest, trying every CDP_PROBE_POLL_MS
 *  until a client gets through or `waitS` seconds pass, so readiness is seen within
 *  a poll rather than one exec round trip per check. Prints the version object and
 *  exits 0 once one does; exits 1 when the wait runs out. */
export function cdpProbeCmd(waitS: number): string[] {
  return ['sh', '-c', `exec node -e "${cdpProbeJs(Math.max(1, Math.ceil(waitS)) * 1000, 2_000)}"`];
}

/** The probe's program: each try waits up to `answerMs` for the answer; tries repeat
 *  every CDP_PROBE_POLL_MS until `waitMs` has passed (0: one try). No double quote,
 *  `$` or backquote, so it goes inside a double-quoted shell word as it is. */
function cdpProbeJs(waitMs: number, answerMs: number): string {
  return `const end=Date.now()+${waitMs};`
    + 'const f=()=>{let done=0;'
    + `const w=new WebSocket('ws://127.0.0.1:${STEEL_PORT}/');`
    + 'const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}'
    + `if(t){console.log(t);process.exit(0)}Date.now()<end?setTimeout(f,${CDP_PROBE_POLL_MS}):process.exit(1)};`
    + `const k=setTimeout(()=>fin(),${answerMs});`
    + "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&JSON.stringify(r.result))};'
    + 'w.onerror=w.onclose=()=>fin()};f()';
}

/** A probe answered when it exited 0 and printed the browser's version object. */
export function cdpProbeOk(r: { exit_code?: number; stdout?: string } | null | undefined): boolean {
  return !!r && (r.exit_code ?? 1) === 0 && /"product"/.test(r.stdout ?? '');
}

/** Chromium after a cold boot or a resume. */
export const CDP_READY_TIMEOUT_MS = 90_000;
/** The sandbox reaching `running`, counted from the create/resume call (which holds up to 60 s
 *  itself). With CDP_READY_TIMEOUT_MS (plus one probe's slack) it keeps a create under Bun's
 *  255 s per-request cap. */
export const SANDBOX_RUNNING_TIMEOUT_MS = 120_000;
/** How often the sandbox row is read while a box that the create/resume hold did not see
 *  reach `running` is still on its way. One primary-key read. */
export const SANDBOX_RUNNING_POLL_MS = 200;
