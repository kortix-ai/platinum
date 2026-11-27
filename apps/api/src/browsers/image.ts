// Every fact about the browser we run, in one place: the pinned browser image
// (headless Chromium for Testing on Ubuntu, Apache-2.0), what of it the guest
// starts, how it is packaged as a template, how its sandbox is sized, and how we
// tell that Chromium is up. A rig finding that changes any of these is a change
// to this file only.

import { createHash } from 'node:crypto';

/** Tags are commit SHAs and can move, so the pin is the digest (the index of tag af957dc; amd64 only). */
const BROWSER_IMAGE = 'docker.io/onkernel/chromium-headless@sha256:3d8e0ae1995b049656f62663b1517a48347781f8f1069c19aa399236faff2443';

/** The CDP endpoint clients reach through the edge. The only port exposed, and only privately. */
export const BROWSER_PORT = 3000;

/** Inside the default org caps. */
export const BROWSER_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;

/** Chromium's profile, on the sandbox root disk so a pause keeps it. The in-guest profile
 *  capture reads its localStorage database (profiles.ts). */
export const PROFILE_DIR = '/var/lib/platinum-browser/profile';
/** Chromium's HOME, owned by the browser user. Not the image's /home/kernel: that home's NSS
 *  database trusts a CA whose private key ships in the image, so any holder of the image could
 *  sign a certificate Chromium accepts for any site. A fresh HOME starts with an empty one. */
const HOME_DIR = '/var/lib/platinum-browser';
/** Chromium's own DevTools port. Bound to 127.0.0.1 by Chromium; profile capture and load use it. */
const CHROMIUM_CDP_PORT = 9222;
const RUN_DIR = '/run/pt-browser';
const APP_LOG = '/var/log/pt-app.log';

/**
 * The image's headless defaults (its wrapper's flag list at the pinned commit), less nothing:
 * they carry its stealth settings (no AutomationControlled, hover and pointer types of a
 * desktop) and leave out the GPU. Ours on top: the profile, the DevTools port, a desktop
 * window, and media that may autoplay with sound (as before).
 *
 * --no-sandbox stays: the browser runs as the image's unprivileged user, and Chromium's own
 * sandbox needs unprivileged user namespaces, which this change has not proven in our guest
 * (browsers.fence records whether the guest allows them).
 */
const CHROMIUM_FLAGS = [
  '--headless=new', `--remote-debugging-port=${CHROMIUM_CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
  '--window-size=1920,1080', '--autoplay-policy=no-user-gesture-required',
  '--disable-background-networking', '--disable-component-update',
  '--accept-lang=en-US,en', '--allow-pre-commit-input',
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  '--crash-dumps-dir=/tmp/chromium-dumps', '--disable-back-forward-cache', '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows', '--disable-blink-features=AutomationControlled', '--disable-breakpad',
  '--disable-client-side-phishing-detection', '--disable-component-extensions-with-background-pages',
  '--disable-crash-reporter', '--disable-crashpad', '--disable-dev-shm-usage',
  '--disable-features=AcceptCHFrame,AutoExpandDetailsElement,AvoidUnnecessaryBeforeUnloadCheckSync,'
    + 'CertificateTransparencyComponentUpdater,DeferRendererTasksAfterInput,DestroyProfileOnBrowserClose,'
    + 'DialMediaRouteProvider,ExtensionManifestV2Disabled,GlobalMediaControls,HttpsUpgrades,ImprovedCookieControls,'
    + 'LazyFrameLoading,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,Translate',
  '--disable-field-trial-config', '--disable-gcm-registration', '--disable-gpu', '--disable-gpu-compositing',
  '--disable-hang-monitor', '--disable-ipc-flooding-protection', '--disable-notifications', '--disable-popup-blocking',
  '--disable-prompt-on-repost', '--disable-renderer-backgrounding', '--disable-search-engine-choice-screen',
  '--disable-software-rasterizer', '--enable-features=WebMCPTesting,DevToolsWebMCPSupport',
  '--enable-use-zoom-for-dsf=false', '--export-tagged-pdf', '--force-color-profile=srgb',
  '--hide-crash-restore-bubble', '--hide-scrollbars', '--metrics-recording-only', '--no-default-browser-check',
  '--no-first-run', '--no-sandbox', '--no-service-autorun', '--ozone-platform=headless', '--password-store=basic',
  '--silent-debugger-extension-api', '--unsafely-disable-devtools-self-xss-warnings', '--use-angle=swiftshader',
  '--use-gl=angle', '--use-mock-keychain',
];

/**
 * The CDP proxy on BROWSER_PORT, run by node from the image. Chromium's DevTools server stays
 * on 127.0.0.1 and accepts a WebSocket only at /devtools/browser/<id>, with a Host of an IP or
 * localhost; a client's URL is the edge's host with any path. Each upgrade is answered by
 * opening that path on Chromium (its id read from Chromium's own /json/version)
 * and joining the two sockets byte for byte: no frame is parsed, so a message of any size
 * passes. Only the WebSocket headers go on; Origin is dropped, so Chromium needs no
 * --remote-allow-origins and its own port refuses every page in the browser.
 *
 * An upgrade that carries an Origin from inside the guest is refused: that is a page in this
 * very browser (on 127.0.0.1 or the guest's own address) reaching for its controls. Clients
 * without a browser send none, and the edge's connection comes from the host, so the
 * dashboard's live view (which does send one) is let through. Anything that is not an
 * upgrade answers 404, and an upgrade that is not a WebSocket handshake (no `Upgrade: websocket`
 * or no Sec-WebSocket-Key) answers 400: this is the only listener reachable from outside the guest.
 */
/** How long an upgrade waits for Chromium's DevTools server before answering 503. */
const UPGRADE_WAIT_MS = 15_000;

const CDP_PROXY_JS = String.raw`
const http = require('http'), net = require('net');
const keep = new Set(['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);
const local = (s) => s.remoteAddress === s.localAddress || /^(::ffff:)?127\./.test(s.remoteAddress || '') || s.remoteAddress === '::1';
// The browser target's path, as Chromium names it on /json/version; null while it does not answer.
const browserPath = () => new Promise((resolve) => {
  const g = http.get({ host: '127.0.0.1', port: ${CHROMIUM_CDP_PORT}, path: '/json/version', timeout: 5000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (d) => { b += d; });
    r.on('end', () => { try { const m = /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(JSON.parse(b).webSocketDebuggerUrl); resolve(m ? m[1] : null); } catch { resolve(null); } });
  });
  g.on('error', () => resolve(null)); g.on('timeout', () => { g.destroy(); resolve(null); });
});
const refuse = (s, status) => s.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
const srv = http.createServer((q, r) => { r.writeHead(404, { 'content-length': 0 }).end(); });
srv.on('upgrade', async (q, c, head) => {
  c.on('error', () => {});
  if (!/^websocket$/i.test(q.headers.upgrade || '') || !q.headers['sec-websocket-key']) return refuse(c, '400 Bad Request');
  if (q.headers.origin && local(c)) return refuse(c, '403 Forbidden');
  // Chromium still starting (a restored browser starts it as the create returns, or a restart):
  // the upgrade waits for it rather than failing, up to UPGRADE_WAIT_MS.
  let path = await browserPath();
  for (const end = Date.now() + ${UPGRADE_WAIT_MS}; !path && Date.now() < end && !c.destroyed;) {
    await new Promise((r) => setTimeout(r, 50));
    path = await browserPath();
  }
  if (!path) return refuse(c, '503 Service Unavailable');
  let req = 'GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:${CHROMIUM_CDP_PORT}\r\n';
  for (let i = 0; i < q.rawHeaders.length; i += 2) if (keep.has(q.rawHeaders[i].toLowerCase())) req += q.rawHeaders[i] + ': ' + q.rawHeaders[i + 1] + '\r\n';
  const u = net.connect(${CHROMIUM_CDP_PORT}, '127.0.0.1');
  const end = () => { u.destroy(); c.destroy(); };
  u.on('error', end); u.on('close', end); c.on('close', end);
  u.on('connect', () => {
    u.setNoDelay(true); c.setNoDelay(true);
    u.write(req + '\r\n');
    if (head && head.length) u.write(head);
    u.pipe(c); c.pipe(u);
  });
});
srv.listen(${BROWSER_PORT}, '0.0.0.0');
`;

/** How the watch asks: Browser.getVersion over a fresh WebSocket through BROWSER_PORT, what a
 *  client asks. websocat is in the image: a static binary, a few ms of CPU per ask. */
const WATCH_EVERY_S = 5;
const WATCH_ANSWER_S = 5;
const WATCH_MISSES = 6;
/** Until the first answer the watch asks every second and counts no miss, unless this long has
 *  passed since the start: as long as a create waits for Chromium (CDP_READY_TIMEOUT_MS). */
const WATCH_BOOT_S = 90;
/** Memory "full" pressure (avg10, %) at or over which the watch neither asks nor counts: a browser
 *  stalled for memory is the memory guard's (pt-guard), which takes its heaviest tab. */
const WATCH_HOLD_MEM_FULL = 10;
const LOG_CAP_BYTES = 16 * 1024 * 1024;
/** A simple command, never a shell function, so `$!` of a backgrounded Chromium is Chromium's own pid. */
const AS_BROWSER = `HOME=${HOME_DIR} setpriv --reuid=kernel --regid=kernel --init-groups --`;
/** The proxy, by its command line and the browser user only: no other process can be named. */
const KILL_PROXY = `pkill -9 -u kernel -f '^node ${RUN_DIR}/cdp-proxy.js'`;

/**
 * The watch beside one Chromium (argv: its pid; or `logs`, the app log's cap), run as root by bash: a long-lived process the
 * memory guard never picks (it spares shells), which waits on a FIFO with `read -t` and reads the
 * pressure with builtins, so it starts no process between asks. While memory "full" pressure is at
 * WATCH_HOLD_MEM_FULL or over it starts none at all. The guard throttles the process that grew most
 * in a second; under a full stall the renderers are blocked and do not grow, while a probe just
 * started still pages itself in: the guard picked the probe ("slowed websocat"), saw it exit on its
 * timeout, and from then on wanted a pick growing 64 MiB/s, which a stalled tab never is, so no
 * tab was taken for minutes (release gate, 2026-11-23).
 */
const WATCH_SH = `exec 3<>${RUN_DIR}/tick
pressure() { p=0; local k a; while read -r k a _; do [ "$k" = full ] && { p=\${a#avg10=}; p=\${p%.*}; }; done </proc/pressure/memory; } 2>/dev/null
if [ "$1" = logs ]; then
  # The app log, copied aside and truncated past LOG_CAP_BYTES; not looked at under pressure.
  while :; do
    read -r -t 10 -u 3 _
    pressure; [ "\${p:-0}" -ge ${WATCH_HOLD_MEM_FULL} ] && continue
    [ "$(wc -c <${APP_LOG})" -gt ${LOG_CAP_BYTES} ] && cp ${APP_LOG} ${APP_LOG}.1 && : >${APP_LOG}
  done
fi
c=$1 up= n=0 soft=1 start=$SECONDS
while kill -0 "$c" 2>/dev/null; do
  t0=$SECONDS
  on=$up; [ $((SECONDS - start)) -ge ${WATCH_BOOT_S} ] && on=1
  pressure
  if [ "\${p:-0}" -ge ${WATCH_HOLD_MEM_FULL} ]; then :
  elif echo '{"id":1,"method":"Browser.getVersion"}' | timeout ${WATCH_ANSWER_S} websocat -1 -t ws://127.0.0.1:${BROWSER_PORT}/ 2>/dev/null | grep -q '"product"'; then up=1 n=0 soft=1
  elif [ -n "$on" ]; then n=$((n + 1))
  fi
  if [ "$n" -ge ${WATCH_MISSES} ]; then
    if [ -n "$soft" ] && curl -sf -m ${WATCH_ANSWER_S} http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1; then
      echo "[pt-browser] CDP on port ${BROWSER_PORT} has not answered for $n checks in a row and Chromium does; restarting the CDP proxy"
      ${KILL_PROXY}; soft= n=0
    else
      echo "[pt-browser] CDP on port ${BROWSER_PORT} has not answered for $n checks in a row; restarting the browser"
      ${KILL_PROXY}; kill -9 "$c" 2>/dev/null; exit
    fi
  fi
  if [ -n "$on" ]; then left=$((${WATCH_EVERY_S} - (SECONDS - t0))); else left=$((1 - (SECONDS - t0))); fi
  [ "$left" -gt 0 ] && read -r -t "$left" -u 3 _
done
`;

/** The image bakes a TLS proxy CA into the system trust store and both users' NSS databases
 *  (CA:TRUE, no name constraints), and ships its private key: anyone holding the image could sign
 *  a certificate for any site that the guest would accept. Removed at boot, before anything
 *  starts: the file, its links, its PEM in the bundle (the block holding the file's second line,
 *  which only it has), the key, and the NSS databases. A few ms; nothing in it runs again once
 *  the file is gone. */
const CA_FILE = '/usr/local/share/ca-certificates/kernel-envoy-proxy.crt';
const DROP_IMAGE_CA = `if [ -f ${CA_FILE} ]; then
  k=$(sed -n 2p ${CA_FILE}) b=/etc/ssl/certs/ca-certificates.crt
  [ -n "$k" ] && awk -v k="$k" '/-----BEGIN CERTIFICATE-----/{i=1;t="";x=0} i{t=t $0 ORS; if($0==k)x=1; if(/-----END CERTIFICATE-----/){i=0; if(!x)printf "%s",t}; next} {print}' $b >$b.new && mv $b.new $b
  rm -rf ${CA_FILE} /etc/ssl/certs/kernel-envoy-proxy.pem /kernel-envoy-proxy.crt /etc/envoy/certs /root/.pki/nssdb /home/kernel/.pki/nssdb
  find /etc/ssl/certs -xtype l -delete
fi`;

/** Set in the capture builder's environment only (BROWSER_RECIPE.capture_env). */
const CAPTURE_ENV = 'PT_BROWSER_CAPTURE';
/** Written once the builder is ready to be captured: the template's capture condition. */
const CAPTURE_READY = `${RUN_DIR}/warm`;
/** Passed by every browser create (envFor). On a restore the host writes the create's env into
 *  PT_ENV_FILE after it has reseeded the guest's kernel random pool, so seeing it there is the
 *  captured guest's signal that it is a browser of its own now. The builder never has it. */
const START_ENV = 'PT_BROWSER_START';
const PT_ENV_FILE = '/etc/pt-env';
/** The FIFO a captured guest also waits on; any CDP probe (cdpProbeCmd) writes to it, so a
 *  host that did not write the env (an older agent) still starts Chromium on the first probe. */
const CAPTURE_GO = `${RUN_DIR}/go`;
/** The flags of a throwaway Chromium run in the builder: its own profile, never the customer's. */
const WARM_PROFILE = `${RUN_DIR}/warm-profile`;
const WARM_FLAGS = CHROMIUM_FLAGS.map((f) => f.startsWith('--user-data-dir=') ? `--user-data-dir=${WARM_PROFILE}` : f);

/**
 * The capture builder never hands out its Chromium. A memory image is restored into every
 * browser made from it, and whatever ran at capture resumes with the same in-process random
 * state in each copy: the kernel's pool is reseeded on restore (host clone hygiene), Chromium's
 * own generators are not. On the rig, 3 browsers restored from one image that still held
 * Chromium returned the same crypto.getRandomValues() bytes and Math.random() values in a new
 * tab (2026-11-24).
 *
 * So the builder runs Chromium once with a throwaway profile, only to fault its files into the
 * page cache the image keeps, kills it, says it is ready, and waits. The image is taken there.
 * A restored browser starts its own Chromium, seeded from the reseeded kernel, as soon as the
 * host has written the create's START_ENV into PT_ENV_FILE (the last step of the restore, after
 * the reseed), or the create's first CDP probe writes CAPTURE_GO, whichever is first. That
 * overlaps Chromium's start with the restore's report to the control plane. A cold boot (no
 * image on the host, or a failed restore) has no CAPTURE_ENV and starts Chromium at once.
 */
const CAPTURE_HOLD = `if [ -n "$${CAPTURE_ENV}" ]; then
  mkdir -p ${WARM_PROFILE} && chown -h kernel:kernel ${WARM_PROFILE}
  ${AS_BROWSER} /usr/bin/chromium ${WARM_FLAGS.join(' ')} &
  c=$! i=0
  until curl -sf -m 1 http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1 || [ $i -ge 600 ]; do sleep 0.1; i=$((i + 1)); done
  kill -9 $c
  for d in /proc/[0-9]*; do
    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "\${d#/proc/}" 2>/dev/null;; esac
  done
  rm -rf ${WARM_PROFILE}
  mkfifo ${CAPTURE_GO}
  : >${CAPTURE_READY}
  bash -c 'exec 4<>${CAPTURE_GO}; while :; do read -r -t 0.02 -u 4 _ && break; while read -r l; do case $l in *${START_ENV}=*) break 2;; esac; done <${PT_ENV_FILE}; done' 2>/dev/null
  rm -f ${CAPTURE_GO}
  echo "[pt-browser] restored from the template image; starting a fresh Chromium"
fi`;

/**
 * What the template runs instead of the image's entrypoint (which starts a display server,
 * dbus, an audio server, a WebDriver server and an HTTP API that runs commands as root, none of
 * which a headless CDP browser needs). Two things run, both as the image's unprivileged user:
 *
 * - Chromium, restarted within a second of exiting. What is left of an earlier one is killed
 *   and its profile lock removed first. Open tabs are lost either way.
 * - The CDP proxy (CDP_PROXY_JS), restarted on its own: it holds no state, so its restart
 *   costs no tab.
 *
 * A Chromium or proxy that is alive but no longer answers (stopped, wedged, held by the
 * memory guard) never exits, so a watch beside each Chromium asks what a client asks every
 * WATCH_EVERY_S, and every second until it first answers, so a browser that wedges right after a
 * start is caught too. Once it has answered (or WATCH_BOOT_S after the start, for one that never
 * comes up), WATCH_MISSES misses in a row (about 30 s) act. When Chromium's own port still answers, only
 * the proxy is restarted and the tabs stay; if the misses go on after that, or Chromium does not
 * answer either, both are killed and restart as on an exit. Chromium answers Browser.getVersion
 * on its browser target while a page is busy (a 45 s full-page capture answered every probe within
 * 3.2 s), so only a browser that stopped answering is restarted. While memory "full" pressure is
 * at WATCH_HOLD_MEM_FULL or over the watch does not ask (WATCH_SH): the memory guard acts on that
 * (it kills the heaviest tab), and a restart would close every client's connection and every tab.
 * The loops are shells, which the guard never picks.
 *
 * Root writes only into paths the browser user cannot have redirected: the run directory is made
 * afresh and stays root's (the proxy only reads from it), a symlink put where the profile goes is
 * removed, and ownership is set with `chown -h`.
 *
 * Chromium's log goes to the app log, which is copied aside and truncated past LOG_CAP_BYTES.
 */
export const BROWSER_SUPERVISOR = `exec >>${APP_LOG} 2>&1
R=${RUN_DIR}
${DROP_IMAGE_CA}
rm -rf $R; [ -L ${PROFILE_DIR} ] && rm -f ${PROFILE_DIR}
mkdir -p ${PROFILE_DIR} $R || exit 1
echo ${Buffer.from(CDP_PROXY_JS).toString('base64')} | base64 -d >$R/cdp-proxy.js
echo ${Buffer.from(WATCH_SH).toString('base64')} | base64 -d >$R/watch.sh
mkfifo $R/tick
chown -h kernel:kernel ${HOME_DIR} ${PROFILE_DIR} || exit 1
bash $R/watch.sh logs &
(while :; do
  ${AS_BROWSER} node $R/cdp-proxy.js
  echo "[pt-browser] the CDP proxy exited ($?); starting it again"
  sleep 0.5
done) &
${CAPTURE_HOLD}
while :; do
  for d in /proc/[0-9]*; do
    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "\${d#/proc/}" 2>/dev/null;; esac
  done
  rm -f ${PROFILE_DIR}/Singleton*
  ${AS_BROWSER} /usr/bin/chromium ${CHROMIUM_FLAGS.join(' ')} &
  c=$!
  bash $R/watch.sh $c &
  w=$!
  wait $c
  echo "[pt-browser] Chromium exited ($?); starting it again"
  kill $w 2>/dev/null
  sleep 1
done`;

/** The build writes an explicit entrypoint into the guest as `exec sh -c "<entrypoint>"`
 *  (infra/scripts/template-from-docker.sh), so the script goes in escaped for double quotes. */
export const forDoubleQuotes = (s: string) => s.replace(/[\\"$`]/g, '\\$&');

/** One look, no waiting: does a CDP client get through right now? What a read of a
 *  running browser asks the guest (browsers/service.ts checkedView). */
export function oneCdpProbe(): { cmd: string[]; timeoutMs: number } {
  return { cmd: cdpProbeCmd(1), timeoutMs: 1_000 + CDP_PROBE_EXEC_SLACK_MS };
}

/** How often the guest asks while it waits. A refused local connect costs a few
 *  milliseconds, so this is cheap even while Chromium is still starting. */
export const CDP_PROBE_POLL_MS = 50;
/** The longest one probe exec waits inside the guest before answering "not yet". */
export const CDP_PROBE_WAIT_MS = 15_000;
/** Added to a probe's wait for its exec timeout: the exec round trip itself. */
export const CDP_PROBE_EXEC_SLACK_MS = 5_000;
/** Between probe execs that failed outright (the guest agent not answering yet). */
export const CDP_PROBE_INTERVAL_MS = 250;

/** What a client does, from inside the guest: a CDP WebSocket through BROWSER_PORT that asks
 *  Browser.getVersion, so the proxy and Chromium are both proven. One node process waits in
 *  the guest, trying every CDP_PROBE_POLL_MS until a client gets through or `waitS` seconds
 *  pass, so readiness is seen within a poll rather than one exec round trip per check. Prints
 *  the version object and exits 0 once one does; exits 1 when the wait runs out. node is in
 *  this image and in the one before it, whose browsers this probe still reads. */
export function cdpProbeCmd(waitS: number): string[] {
  const s = Math.max(1, Math.ceil(waitS));
  return ['sh', '-c',
    `[ -p ${CAPTURE_GO} ] && timeout 1 sh -c 'echo >${CAPTURE_GO}'; `
    + `exec node -e "const end=Date.now()+${s * 1000};`
    + 'const f=()=>{let done=0;'
    + `const w=new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/');`
    + 'const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}'
    + `if(t){console.log(t);process.exit(0)}Date.now()<end?setTimeout(f,${CDP_PROBE_POLL_MS}):process.exit(1)};`
    + 'const k=setTimeout(()=>fin(),2000);'
    + "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&JSON.stringify(r.result))};'
    + 'w.onerror=w.onclose=()=>fin()};f()"'];
}

/** A probe answered when it exited 0 and printed the browser's version object. */
export function cdpProbeOk(r: { exit_code?: number; stdout?: string } | null | undefined): boolean {
  return !!r && (r.exit_code ?? 1) === 0 && /"product"/.test(r.stdout ?? '');
}

/** Everything that goes into the template. Any change to it is a new template (below). */
const BROWSER_RECIPE = {
  image: BROWSER_IMAGE,
  entrypoint: forDoubleQuotes(BROWSER_SUPERVISOR),
  default_cpu: BROWSER_SANDBOX.cpu,
  default_ram_mb: BROWSER_SANDBOX.ram_mb,
  default_disk_gb: BROWSER_SANDBOX.disk_gb,
  size_mb: 4096,
  // Stateful: each host boots the template once and keeps that VM's memory once it is held
  // before Chromium (CAPTURE_HOLD); a create restores it instead of booting.
  capture: 'stateful',
  captureCondition: { cmd: `test -f ${CAPTURE_READY}`, timeoutSec: 300 },
  capture_env: { [CAPTURE_ENV]: '1' },
} as const;

/** Every browser template's name starts with one of these, whatever its recipe: the current
 *  prefix, then the one before it, whose ready template serves creates until the current one
 *  is built (service.ts readyTemplateId). */
export const BROWSER_TEMPLATE_PREFIXES = ['browser-', 'steel-browser-'] as const;

/** The per-sandbox env a create passes for a template of this name. The current image takes
 *  only START_ENV, which releases a browser restored from the template's image (CAPTURE_HOLD);
 *  everything else is in its recipe. The previous image, whose ready template serves creates
 *  while the current one builds, read its profile path, extra flags and dropped flags from env;
 *  without them its profile would live in /tmp and its session recorder would load. */
export function envFor(templateName: string): Record<string, string> | undefined {
  if (!templateName.startsWith(BROWSER_TEMPLATE_PREFIXES[1])) return { [START_ENV]: '1' };
  const recorder = '/app/api/extensions/recorder';
  return {
    CHROME_USER_DATA_DIR: PROFILE_DIR,
    CHROME_ARGS: '--autoplay-policy=no-user-gesture-required',
    FILTER_CHROME_ARGS: `--load-extension=${recorder} --disable-extensions-except=${recorder}`,
  };
}

/** The global template, named from the pin and the recipe: an install already holding
 *  an older recipe's template builds this one rather than reusing the old one by name. */
export const BROWSER_TEMPLATE = `${BROWSER_TEMPLATE_PREFIXES[0]}${BROWSER_IMAGE.split('@sha256:')[1].slice(0, 8)}-${
  createHash('sha256').update(JSON.stringify(BROWSER_RECIPE)).digest('hex').slice(0, 8)}`;

/** Body for POST /v1/templates/from-image (global, admin only). */
export const BROWSER_TEMPLATE_BUILD = { global: true, name: BROWSER_TEMPLATE, ...BROWSER_RECIPE } as const;

/** Chromium after a cold boot or a resume. */
export const CDP_READY_TIMEOUT_MS = 90_000;
/** The sandbox reaching `running`, counted from the create/resume call (which holds up to 60 s
 *  itself). With CDP_READY_TIMEOUT_MS (plus one probe's slack) it keeps a create under Bun's
 *  255 s per-request cap. */
export const SANDBOX_RUNNING_TIMEOUT_MS = 120_000;
/** How often the sandbox row is read while a box that the create/resume hold did not see
 *  reach `running` is still on its way. One primary-key read. */
export const SANDBOX_RUNNING_POLL_MS = 200;
