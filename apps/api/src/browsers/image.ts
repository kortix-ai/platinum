// Every fact about the browser we run, in one place: the pinned browser image
// (headless Chromium for Testing on Ubuntu, Apache-2.0), what of it the guest
// starts, how it is packaged as a template, how its sandbox is sized, and how we
// tell that Chromium is up. A rig finding that changes any of these is a change
// to this file only.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';
import { PROXY_FORWARDER_JS } from './proxyGuest';
import { WBA_SIGNER_SCRIPT } from './webBotAuthGuest';

/** Tags are commit SHAs and can move, so the pin is the digest (the index of tag af957dc; amd64 only). */
const BROWSER_IMAGE = 'docker.io/onkernel/chromium-headless@sha256:3d8e0ae1995b049656f62663b1517a48347781f8f1069c19aa399236faff2443';

/** The headful variant's image: the same upstream commit (af957dc) as BROWSER_IMAGE, so the same
 *  Chromium build, plus an X server (Xvfb), a window manager (openbox) and a desktop's font set
 *  (DESKTOP_FONT_PACKAGES, which the headless template installs too). amd64 only. */
const HEADFUL_IMAGE = 'docker.io/onkernel/chromium-headful@sha256:de0a4992b546f880ce13a1aa58235be11b9e1185133fde5ec790b8fad0de0559';

/** The headful image's font packages, as its Dockerfile installs them (read off the image's
 *  history at the pin). The headless image has four of them (Noto CJK, emoji and mono, Nanum), so
 *  its Chromium found 7 of 60 common families where the headful one found 51, and fingerprinters
 *  saw it: no fonts at all, or "masking detected", on headless alone. */
export const DESKTOP_FONT_PACKAGES = [
  'fonts-liberation', 'fonts-liberation2', 'fonts-noto-cjk', 'fonts-noto-color-emoji', 'fonts-noto-core', 'fonts-noto-mono',
  'fonts-nanum', 'fonts-dejavu-core', 'fonts-dejavu-extra', 'fonts-freefont-ttf', 'fonts-ubuntu', 'fonts-opensymbol',
  'fonts-roboto', 'fonts-croscore', 'fonts-smc-chilanka', 'fonts-hosny-amiri', 'fonts-indic', 'fonts-kacst', 'fonts-kacst-one',
  'fonts-khmeros-core', 'fonts-lao', 'fonts-lklug-sinhala', 'fonts-sil-abyssinica', 'fonts-sil-padauk', 'fonts-thai-tlwg',
  'fonts-tibetan-machine', 'fonts-sarai', 'fonts-urw-base35', 'fonts-crosextra-carlito', 'fonts-crosextra-caladea',
  'fonts-lato', 'fonts-font-awesome',
] as const;

/** Ubuntu's archive as it stood when the headful image installed those fonts (its history at the
 *  pin: that layer was made 2026-11-17T19:38:03Z), from Ubuntu's snapshot service. The headless
 *  template installs them from there and nowhere else, so it gets the very versions the headful
 *  image has (all 135 font and fontconfig packages dpkg lists, 2026-12-03), and they never drift:
 *  a different archive is a different recipe, so a different template name. */
const UBUNTU_SNAPSHOT = 'https://snapshot.ubuntu.com/ubuntu/20261117T193803Z';

/** The headless template's one build step: those fonts, then fc-cache as the headful image runs it.
 *  apt reads only the snapshot (a sources list of its own; the image's lists, an Envoy repository
 *  among them, are not read), fails on any fetch that fails and retries each five times, as the
 *  runner images do (runners/images/recipe.ts). The image keeps every package apt fetches (its apt
 *  config), so they, the lists and the sources list are removed: the template grows by the fonts
 *  alone (163 MB unpacked). The snapshot serves about 0.9 MB/s here, so the build takes about 7
 *  minutes more (a dev box). With it, the pinned headless image's fonts (files and families, as
 *  fc-list names them) are the headful image's, and its Chromium finds the same 51 of 60
 *  (2026-12-03). In the build, not the entrypoint: nothing is fetched at boot, and the
 *  entrypoint's cap (TEMPLATE_CMD_MAX) is not touched. */
const DESKTOP_FONTS_STEP = {
  op: 'run',
  cmd: `export DEBIAN_FRONTEND=noninteractive S=${UBUNTU_SNAPSHOT} && mkdir -p /tmp/pt-fonts && printf 'deb %s jammy main universe\\n`
    + `deb %s jammy-updates main universe\\ndeb %s jammy-security main universe\\n' $S $S $S >/tmp/pt-fonts/fonts.list && `
    + `A='-o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts=/tmp/pt-fonts -o Acquire::Retries=5' && `
    + `apt-get $A update --error-on=any && apt-get $A install -y --no-install-recommends ${DESKTOP_FONT_PACKAGES.join(' ')} && `
    + 'rm -r /tmp/pt-fonts && apt-get clean && rm -rf /var/lib/apt/lists/* && fc-cache -f',
} as const;

/** A browser is headless (the default) or headful: a real Chromium window on a virtual display. */
export type BrowserKind = 'headless' | 'headful';

/** The CDP endpoint clients reach through the edge. The only port exposed, and only privately. */
export const BROWSER_PORT = 3000;

/** Inside the default org caps. */
export const BROWSER_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;
/** The headful browser's sandbox: the same, measured to fit. The display costs about 80 MiB:
 *  Xvfb about 66 MiB PSS (its 1920x1080x24 framebuffer included) and openbox 10 MiB, with
 *  Chromium's own processes about the same as headless (Linux, 8 vCPU, same flags, same
 *  Chromium; idle 321 MiB against 235 MiB, three news pages 500 against 463, 2026-11-29). A
 *  bigger size would also put headful past the default per-sandbox RAM cap (2048 MiB,
 *  limits.org_max_ram_mb), so a free org could not create one. */
export const HEADFUL_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;

/** The headful browser's screen: what screen.width/height, colorDepth and devicePixelRatio read. */
export const HEADFUL_SCREEN = { width: 1920, height: 1080, depth: 24, dpi: 96 } as const;
/** The headful screen's work area: the screen less a 32 px top bar, as on a GNOME desktop (the
 *  headless Linux fingerprint's, fingerprint.ts WORK_AREA). The window manager keeps it free
 *  (HEADFUL_DISPLAY), so screen.availHeight reads 1048 and the maximized window sits below it.
 *  With none, availHeight was the screen's own and the window covered it all: creepjs counted
 *  both as headless (like-headless 50% headful against 38% headless, Dev 2026-12-03). */
export const HEADFUL_WORK_AREA = { top: 32, bottom: 0 } as const;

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
/** Per-browser launch settings, written by the control plane (browsers/proxy.ts) and read by the
 *  supervisor at each Chromium start. Root's, on the root disk so a pause or a cold boot keeps it:
 *  `flags` (more Chromium flags, one line), `env` (TZ= and LANG= for Chromium, one line), `upstream.json` (the proxy
 *  forwarder's config with the upstream's credentials, owned by `nobody` alone). */
export const LAUNCH_DIR = '/var/lib/pt-browser-launch';
/** Restricted CDP (guest/cdp-filter.cjs): the filter the CDP proxy loads for a browser created
 *  with cdp_access "restricted". The create writes it here, root's and 0644 (the proxy runs as the
 *  browser user and only reads it), on the root disk so a pause or a cold boot keeps it. The
 *  sandbox env names the mode too (CDP_ACCESS_ENV), so the proxy refuses every client until the
 *  filter is in place. Nothing writes either after the create, so the mode never weakens. */
export const CDP_FILTER_FILE = `${LAUNCH_DIR}/cdp-filter.cjs`;
export const CDP_ACCESS_ENV = 'PT_BROWSER_CDP_ACCESS';
/** In the env of a browser created with console_events (service.ts): its CDP proxy lets the
 *  clients' Runtime domain reach Chromium, so they get the page's console calls and errors, and
 *  pages can tell a client is attached (guest/cdp-proxy.cjs part 4). A PT_BROWSER_ name, so a
 *  guest restored from the template's image exports it before the proxy starts (CAPTURE_HOLD). */
export const CONSOLE_EVENTS_ENV = 'PT_BROWSER_CONSOLE_EVENTS';
/** The same, as a file the create writes beside the launch settings (root's, 0644, on the root disk
 *  so a pause or a cold boot keeps it), which the proxy reads at each client: a guest restored from
 *  the template's image may run its proxy before the host wrote the create's env (CAPTURE_HOLD). */
export const CONSOLE_EVENTS_FILE = `${LAUNCH_DIR}/console-events`;
/** Writes CONSOLE_EVENTS_FILE, once the supervisor has made the launch directory. */
export const consoleEventsMarkCmd = (): string[] => ['sh', '-c',
  `i=0; until [ -d ${LAUNCH_DIR} ]; do i=$((i+1)); [ $i -gt 100 ] && exit 3; sleep 0.1; done; : >${CONSOLE_EVENTS_FILE} && chmod 644 ${CONSOLE_EVENTS_FILE}`];
/** The in-guest proxy forwarder (proxyGuest.ts) on 127.0.0.1, when the browser has a proxy. */
export const PROXY_FORWARDER_PORT = 18120;
export const PROXY_FORWARDER_JS_PATH = `${RUN_DIR}/fwd.js`;
/** Web Bot Auth (webBotAuthGuest.ts): root's directory on the root disk, so a browser
 *  signs again after a cold resume; the create writes its config there. */
const WBA_DIR = '/var/lib/platinum-wba';
export const WBA_CONFIG = `${WBA_DIR}/config.json`;
const WBA_READY = `${RUN_DIR}/wba-ready`;
const APP_LOG = '/var/log/pt-app.log';

/**
 * The image's headless defaults (its wrapper's flag list at the pinned commit), less three that
 * no desktop Chrome looks like: --disable-notifications (it removes window.Notification itself),
 * and --disable-software-rasterizer without --enable-unsafe-swiftshader (together: no WebGL at
 * all; with SwiftShader allowed, WebGL renders on the CPU, and only on pages that ask for it).
 * They carry its stealth settings (no AutomationControlled, hover and pointer types of a
 * desktop) and leave out the GPU. Ours on top: the profile, the DevTools port, media that may
 * autoplay with sound (as before), and fake capture devices, so enumerateDevices lists the
 * microphone, camera and speaker any desktop has (unlabelled until a page is granted them, which
 * a headless browser never is). The window, screen, languages and UA come from the fingerprint
 * (FINGERPRINT_FLAGS). IsolateSandboxedIframes is off, so a sandboxed srcdoc iframe stays in its
 * page's renderer and gets the page's init script (guest/stealth.cjs) before its own inline
 * script; in a renderer of its own, that script ran first and read Chromium's real values.
 *
 * --no-sandbox stays: the browser runs as the image's unprivileged user, and Chromium's own
 * sandbox needs unprivileged user namespaces, which this change has not proven in our guest
 * (browsers.fence records whether the guest allows them).
 */
export const CHROMIUM_FLAGS = [
  '--headless=new', `--remote-debugging-port=${CHROMIUM_CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
  '--autoplay-policy=no-user-gesture-required', '--use-fake-device-for-media-stream', '--enable-unsafe-swiftshader',
  '--disable-background-networking', '--disable-component-update',
  '--allow-pre-commit-input',
  '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  '--crash-dumps-dir=/tmp/chromium-dumps', '--disable-back-forward-cache', '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows', '--disable-blink-features=AutomationControlled', '--disable-breakpad',
  '--disable-client-side-phishing-detection', '--disable-component-extensions-with-background-pages',
  '--disable-crash-reporter', '--disable-crashpad', '--disable-dev-shm-usage',
  '--disable-features=AcceptCHFrame,AutoExpandDetailsElement,AvoidUnnecessaryBeforeUnloadCheckSync,'
    + 'CertificateTransparencyComponentUpdater,DeferRendererTasksAfterInput,DestroyProfileOnBrowserClose,'
    + 'DialMediaRouteProvider,ExtensionManifestV2Disabled,GlobalMediaControls,HttpsUpgrades,ImprovedCookieControls,'
    + 'IsolateSandboxedIframes,LazyFrameLoading,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,Translate',
  '--disable-field-trial-config', '--disable-gcm-registration', '--disable-gpu', '--disable-gpu-compositing',
  '--disable-hang-monitor', '--disable-ipc-flooding-protection', '--disable-popup-blocking',
  '--disable-prompt-on-repost', '--disable-renderer-backgrounding', '--disable-search-engine-choice-screen',
  '--enable-features=WebMCPTesting,DevToolsWebMCPSupport',
  '--enable-use-zoom-for-dsf=false', '--export-tagged-pdf', '--force-color-profile=srgb',
  '--hide-crash-restore-bubble', '--hide-scrollbars', '--disable-gpu-process-crash-limit', '--disable-infobars', '--metrics-recording-only', '--no-default-browser-check',
  '--no-first-run', '--no-sandbox', '--no-service-autorun', '--ozone-platform=headless', '--password-store=basic',
  '--silent-debugger-extension-api', '--unsafely-disable-devtools-self-xss-warnings', '--use-angle=swiftshader',
  '--use-gl=angle', '--use-mock-keychain',
];

/**
 * The headful browser's flags: the headless list without what makes it headless and what a
 * desktop Chromium never has. No --headless, an X11 window instead of the headless platform,
 * and scrollbars kept (a desktop Chromium's take 15 px of the viewport; none at all is a tell).
 * The window is maximized by the window manager, so outerWidth/outerHeight are the work area's
 * (HEADFUL_WORK_AREA); with --window-size beside it Chromium mapped a 1919x1079 window that was
 * never maximized (rig, 2026-11-29), so it has none.
 *
 * WebGL: SwiftShader (CPU) serves WebGL and WebGL2, as in the headless list (which already
 * carries --enable-unsafe-swiftshader and no --disable-software-rasterizer). The GPU process runs unsandboxed like every other Chromium
 * process here (--no-sandbox); the boundary stays the VM.
 */
const HEADFUL_DROPPED = new Set(['--headless=new', '--ozone-platform=headless', '--hide-scrollbars']);
export const HEADFUL_FLAGS = [
  ...CHROMIUM_FLAGS.filter((f) => !HEADFUL_DROPPED.has(f)),
  '--ozone-platform=x11', '--start-maximized',
];

/**
 * The page every Chromium start opens, headless or headful, full or restricted CDP. Without one,
 * Chromium opens its New Tab page, which the image's managed policy sends to
 * https://start.duckduckgo.com/ (NewTabPageLocation): a network load at every start, through the
 * browser's proxy if it has one. A first load that is cancelled leaves the tab on its initial empty
 * document, a page target whose URL is '' that never commits, and Playwright's connectOverCDP
 * waits for that page forever (Dev, 2026-12-03: a fresh browser in that state hung it 60 s). about:blank
 * commits at once, without the network, so a client's first page is always a committed one. The
 * New Tab page was also one of Chromium's own pages, which neither a restricted browser's filter
 * nor a live link takes commands on, and the dashboard's live view does not show.
 */
export const CHROMIUM_START_URL = 'about:blank';

/**
 * The fingerprint's switches, from the sandbox env a create passes (fingerprint.ts
 * fingerprintEnv), each expanded by the guest's sh inside double quotes, so a value is one
 * argument and is never evaluated. Without them (a create of an older API), Chromium gets the
 * defaults it had before fingerprints: a 1920x1080 window and en-US.
 */
const FINGERPRINT_IDENTITY_FLAGS = [
  '"--accept-lang=${PT_BROWSER_ACCEPT_LANG:-en-US,en}"',
  '${PT_BROWSER_LANG:+"--lang=$PT_BROWSER_LANG"}', '${PT_BROWSER_UA:+"--user-agent=$PT_BROWSER_UA"}',
];
export const FINGERPRINT_FLAGS = [
  '"--window-size=${PT_BROWSER_WINDOW:-1920,1080}"', '"--window-position=${PT_BROWSER_WINDOW_POS:-0,0}"', ...FINGERPRINT_IDENTITY_FLAGS,
  '${PT_BROWSER_SCREEN:+"--screen-info=$PT_BROWSER_SCREEN"}',
].join(' ');
/** Headful: the screen is the display's (HEADFUL_SCREEN) and the window manager maximizes the
 *  window, so neither --window-size nor the headless-only --screen-info goes in; the rest does. */
export const HEADFUL_FINGERPRINT_FLAGS = FINGERPRINT_IDENTITY_FLAGS.join(' ');

/** The guest-side programs (guest/, each file says what it does): the CDP proxy on BROWSER_PORT,
 *  the only listener reachable from outside the guest, and the init script it injects. The
 *  supervisor writes both into the run directory; the proxy loads the script from beside itself. */
const guestFile = (name: string) => readFileSync(join(import.meta.dir, 'guest', name), 'utf8');
const CDP_PROXY_JS = guestFile('cdp-proxy.cjs');
const STEALTH_JS = guestFile('stealth.cjs');
/** Not in the template: the create writes it into a restricted browser (CDP_FILTER_FILE). A
 *  global template's entrypoint is capped at 65536 characters (templateSpecSteps.ts
 *  TEMPLATE_ENTRYPOINT_MAX_GLOBAL); with this file in it (61344 as base64) it would be over. */
export const CDP_FILTER_JS = guestFile('cdp-filter.cjs');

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

/** The image's managed Chromium policy blocks notifications and geolocation for every site
 *  (DefaultNotificationsSetting and DefaultGeolocationSetting 2): Notification.permission reads
 *  "denied" before a page ever asks, which is how a headless browser looks. Both lines go at
 *  boot, so a site sees the "default" and "prompt" a desktop Chrome starts with (a headless
 *  prompt is never answered, so nothing is granted). Each key is on a line of its own between
 *  others, so the file stays valid JSON; the rest of the policy is left as it is. */
const POLICY_FILE = '/etc/chromium/policies/managed/policy.json';
/** The image's policy also opens every new tab on https://start.duckduckgo.com/ (NewTabPageLocation):
 *  each boot's first tab and every tab a CDP client opened loaded DuckDuckGo, through the customer's
 *  proxy when there is one (e2e 2026-12-03). New tabs open about:blank, Chromium's own CDP default.
 *  AllowFileSelectionDialogs false: a file input clicked without interception opened a GTK dialog in a
 *  headful browser that nothing (CDP, the screencast, the live view) could see, holding X focus until
 *  its tab closed; an intercepted file chooser (Playwright's, Puppeteer's) works as before.
 *  SpellcheckEnabled false: Chromium fetched a 452 KB dictionary at start, through the residential
 *  exit when there is one, with the exit IP in the URL (e2e 2026-12-03). Every edit
 *  is idempotent: a cold boot runs it again on the same file. */
export const UNBLOCK_PERMISSIONS = `[ -f ${POLICY_FILE} ] && sed -i -e '/"DefaultNotificationsSetting"\\|"DefaultGeolocationSetting"/d' -e 's#"NewTabPageLocation": *"[^"]*"#"NewTabPageLocation": "about:blank"#' ${POLICY_FILE} && { grep -q '"AllowFileSelectionDialogs"' ${POLICY_FILE} || sed -i '0,/^{/s//{\\n  "AllowFileSelectionDialogs": false,\\n  "SpellcheckEnabled": false,/' ${POLICY_FILE}; }`;

/** Restricted CDP's enforcing layer inside Chromium: a managed policy the supervisor writes before
 *  Chromium starts, for a browser whose env names the mode (CDP_ACCESS_ENV). Its URLBlocklist
 *  keeps every tab, frame and page script off file://, Chromium's own pages and its DevTools port
 *  on any host (127.0.0.1, 127.1, localhost, *.localhost, [::ffff:7f00:1] all reach it). A page on
 *  that port's origin could ask its /json/new for a tab on file:// and read the profile; the CDP
 *  filter refuses a client's navigation there, and this stops a page that sends itself. The
 *  DevTools HTTP and WebSocket endpoints are not navigations, so the proxy, profile capture and
 *  the request signer still reach them. Chrome for Testing reads /etc/opt/chrome_for_testing/
 *  policies, which the image links to /etc/chromium/policies (beside POLICY_FILE). A write that
 *  fails ends the supervisor before Chromium starts, so the create's wait for CDP fails.
 *
 *  This policy is restricted CDP's enforcing layer for where a page can be; the CDP filter is
 *  defence in depth beside it (guest/cdp-filter.cjs says where it falls short). So the filter
 *  answers no client until it has proven the policy in force on its Chromium, and the create
 *  writes it as well (writeRestrictedPolicyCmd: a guest restored without the create's env has
 *  none from this supervisor), proves it from inside the guest and restarts Chromium once when it
 *  is not in force (restrictedCdpProbeCmd, RESTART_CHROMIUM_CMD). */
export const RESTRICTED_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-restricted-cdp.json';
export const restrictedPolicy = (devtoolsPort: number) => ({
  URLBlocklist: ['file://*', 'chrome://*', 'chrome-untrusted://*', 'devtools://*', `*:${devtoolsPort}`],
  // Chromium's own UI (the omnibox popup and other *.top-chrome bubbles) stays. Blocked, it turns
  // into a "page" target that Playwright adopts, and its exposeFunction fails on it (measured,
  // Chrome for Testing 159). No page or client can open one; the CDP filter refuses its session.
  URLAllowlist: ['chrome://top-chrome'],
});
const WRITE_RESTRICTED_POLICY = `[ -z "$${CDP_ACCESS_ENV}" ] || { mkdir -p ${RESTRICTED_POLICY_FILE.replace(/\/[^/]+$/, '')} && echo '${JSON.stringify(restrictedPolicy(CHROMIUM_CDP_PORT))}' >${RESTRICTED_POLICY_FILE}; } || exit 1
`;

/** The X display the headful browser draws on, its socket directory, and what waits for it. */
const X_DISPLAY = ':1';
const X_SOCKETS = '/tmp/.X11-unix';
/** Bounded (10 s): a Chromium started without a display exits, and the loop starts it again. */
const WAIT_FOR_DISPLAY = `  n=0; until [ -S ${X_SOCKETS}/X1 ] && DISPLAY=${X_DISPLAY} xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done`;

/**
 * The headful browser's display: Xvfb (a framebuffer X server: no GPU, no input devices, no
 * listening port, only its socket in the guest) and openbox, the window manager, so Chromium's
 * window is maximized and focused as on a desktop (with none, a page reads document.hasFocus()
 * false). Both as the browser user, each restarted on its own when it exits; a lost display
 * takes Chromium with it, and Chromium's loop waits for the display before starting it again.
 * The socket directory is made afresh by root (a symlink left there is removed, not followed).
 * openbox reads the image's own config with margins added, root's in the run directory: they keep
 * the work area's top bar (HEADFUL_WORK_AREA) out of a maximized window and out of _NET_WORKAREA,
 * which Chromium reads for screen.avail*. An image with no config to add them to (sed says so in
 * the log) gets a minimal one: the window still leaves the bar the fingerprint says is there.
 */
const OPENBOX_RC = '/etc/xdg/openbox/rc.xml';
const HEADFUL_DISPLAY = `X=${X_SOCKETS}
rm -rf $X /tmp/.X1-lock; mkdir -m 1777 $X || exit 1
m='<margins><top>${HEADFUL_WORK_AREA.top}</top></margins>' o=$R/openbox.xml
sed "s#</openbox_config>#$m&#" ${OPENBOX_RC} >$o; grep -q margins $o || echo "<openbox_config>$m</openbox_config>" >$o
(while :; do
  ${AS_BROWSER} Xvfb ${X_DISPLAY} -screen 0 ${HEADFUL_SCREEN.width}x${HEADFUL_SCREEN.height}x${HEADFUL_SCREEN.depth} -dpi ${HEADFUL_SCREEN.dpi} -ac -nolisten tcp
  echo "[pt-browser] the display server exited ($?); starting it again"
  rm -f $X/X1 /tmp/.X1-lock
  sleep 0.5
done) &
(while :; do
  until [ -S $X/X1 ]; do sleep 0.1; done
  DISPLAY=${X_DISPLAY} ${AS_BROWSER} openbox --sm-disable --config-file $o
  echo "[pt-browser] the window manager exited ($?); starting it again"
  sleep 0.5
done) &
`;

/** The guest files go into the template's entrypoint, which the templates routes cap at 65536
 *  characters for a global template, with a spec build's Dockerfile line of at most 65535 bytes
 *  (templateSpecSteps.ts TEMPLATE_ENTRYPOINT_MAX_GLOBAL, SPEC_LINE_MAX_BYTES): as
 *  JavaScript without comments or whitespace (the same code), all in one JSON object,
 *  brotli-compressed and base64, which the image's node unpacks into the run directory. */
// `minify` is a Transpiler option bun-types does not list yet.
type TranspilerOpts = ConstructorParameters<typeof Bun.Transpiler>[0];
const minifier = new Bun.Transpiler({ loader: 'js', minify: { whitespace: true, syntax: true, identifiers: false } } as TranspilerOpts);
/** The same with local names shortened too, for the programs node runs (never the page script,
 *  whose function names a page can read). */
const shrinker = new Bun.Transpiler({ loader: 'js', minify: { whitespace: true, syntax: true, identifiers: true } } as TranspilerOpts);
/** Every guest file the supervisor writes into the run directory, in one packed JSON object
 *  that the image's node unpacks: one stream compresses across the files. */
const guestBundle = (flags: readonly string[], extra: Record<string, string> = {}) => brotliCompressSync(JSON.stringify({
  'chromium.flags': flags.join(' '),
  'cdp-proxy.js': shrinker.transformSync(CDP_PROXY_JS),
  'stealth.cjs': minifier.transformSync(STEALTH_JS),
  'fwd.js': shrinker.transformSync(PROXY_FORWARDER_JS),
  'watch.sh': WATCH_SH,
  'env-wait.sh': ENV_COMPLETE_WAIT,
  // The image's managed policy, edited before any Chromium starts (UNBLOCK_PERMISSIONS); a file, so
  // the entrypoint stays under its cap.
  'policy.sh': UNBLOCK_PERMISSIONS,
  'wba-signer.js': shrinker.transformSync(WBA_SIGNER_SCRIPT),
  ...extra,
}), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT } }).toString('base64');
/** The files a supervisor writes into the run directory, by name, as the guest unpacks them. */
export function guestFiles(supervisor: string): Record<string, string> {
  const m = /^echo ([A-Za-z0-9+/=]+) \| base64 -d \| node -e /m.exec(supervisor);
  if (!m) throw new Error('no guest files in the supervisor');
  return JSON.parse(brotliDecompressSync(Buffer.from(m[1], 'base64')).toString('utf8'));
}
// The minifier gives a module that names __dirname or __filename an empty one of its own.
for (const src of [CDP_PROXY_JS, STEALTH_JS, PROXY_FORWARDER_JS, WBA_SIGNER_SCRIPT]) {
  if (/__dirname|__filename/.test(src)) throw new Error('a guest program names __dirname or __filename, which the minifier empties');
}
// Chromium's switches go in as a file read back unquoted: none holds a space or a glob character.
for (const f of [...CHROMIUM_FLAGS, ...HEADFUL_FLAGS]) if (/[\s*?[\]'"$`\\]/.test(f)) throw new Error(`switch not safe unquoted: ${f}`);

/** Set in the capture builder's environment only (BROWSER_RECIPE.capture_env). */
const CAPTURE_ENV = 'PT_BROWSER_CAPTURE';
/** Written once the builder is ready to be captured: the template's capture condition. */
const CAPTURE_READY = `${RUN_DIR}/warm`;
/** Passed by every browser create (envFor). On a restore the host writes the create's env into
 *  PT_ENV_FILE after it has reseeded the guest's kernel random pool, so seeing it there is the
 *  captured guest's signal that it is a browser of its own now. The builder never has it. */
const START_ENV = 'PT_BROWSER_START';
/** The sha256 a create sends of its other PT_BROWSER_ lines (ENV_COMPLETE_WAIT). */
export const SUM_ENV = 'PT_BROWSER_SUM';
/** Chromium switches a create knows before the browser starts (service.ts: a managed proxy's), read
 *  at every Chromium start. A launch file written later ($L/flags, proxy.ts applyLaunch) replaces
 *  them: it carries them too. Set only by the browser service, from constants. */
export const LAUNCH_FLAGS_ENV = 'PT_BROWSER_LAUNCH_FLAGS';
const PT_ENV_FILE = '/etc/pt-env';
/** The FIFO a captured guest also waits on; any probe (cdpProbeCmd, proxyListeningCmd) writes
 *  to it, so a host that did not write the env (an older agent) still starts the browser on the
 *  first probe. */
const CAPTURE_GO = `${RUN_DIR}/go`;
const RELEASE_HOLD = `[ -p ${CAPTURE_GO} ] && timeout 1 sh -c 'echo >${CAPTURE_GO}'; `;
/** A throwaway Chromium's profile in the builder, never the customer's (the later switch wins). */
const WARM_PROFILE = `${RUN_DIR}/warm-profile`;

/**
 * The capture builder never hands out its Chromium. A memory image is restored into every
 * browser made from it, and whatever ran at capture resumes with the same in-process random
 * state in each copy: the kernel's pool is reseeded on restore (host clone hygiene), Chromium's
 * own generators are not. On the rig, 3 browsers restored from one image that still held
 * Chromium returned the same crypto.getRandomValues() bytes and Math.random() values in a new
 * tab (2026-11-24).
 *
 * So the builder runs Chromium once with a throwaway profile, only to fault its files into the
 * page cache the image keeps, kills it, says it is ready, and waits, before the CDP proxy or
 * Chromium starts. The image is taken there. A restored browser goes on as soon as the host has
 * written the create's START_ENV into PT_ENV_FILE (the last step of the restore, after the
 * reseed), or a probe writes CAPTURE_GO, whichever is first. The builder's environment has none
 * of the create's, and the fingerprint is in the create's (fingerprint.ts fingerprintEnv, read by
 * Chromium's switches and by the CDP proxy at its start), so the PT_BROWSER_ lines of
 * PT_ENV_FILE are exported first, each as a literal value; the proxy and Chromium then start as
 * on a cold boot. A cold boot (no image on the host, or a failed restore) has no CAPTURE_ENV and
 * starts both at once.
 */
/**
 * The create's env is read only once it is whole. The host writes PT_ENV_FILE at the restore and
 * the control plane writes it again just after, neither atomically, while this hold reads it: the
 * first START line was enough, and about 1 restored browser in 8 exported a torn file and ran its
 * whole session with no fingerprint (HeadlessChrome in the UA, UTC, SwiftShader; e2e 2026-12-03,
 * three testers, 4/34, 3/28, 6/35). A create of this API sends START=2 and SUM, the sha256 of its
 * PT_BROWSER_ lines but SUM, sorted bytewise (service.ts withEnvSum): the hold reads the file into
 * one snapshot until that snapshot's sum matches, for at most about 3 s by the clock, and exports from it. START=1
 * (an older API) is taken as before.
 */
export const ENV_COMPLETE_WAIT = `pt_env_ok() {
    case "$(printf '%s\\n' "$1" | sed -n 's/^${START_ENV}=//p' | tail -1)" in 1) return 0;; 2) ;; *) return 1;; esac
    w=$(printf '%s\\n' "$1" | sed -n 's/^${SUM_ENV}=//p' | tail -1)
    [ -n "$w" ] && [ "$(printf '%s\\n' "$1" | grep '^PT_BROWSER_' | grep -v '^${SUM_ENV}=' | LC_ALL=C sort | sha256sum | cut -c1-64)" = "$w" ]
  }
  pt_env=$(cat ${PT_ENV_FILE} 2>/dev/null); pt_end=$(($(date +%s) + 3))
  until pt_env_ok "$pt_env" || [ "$(date +%s)" -ge "$pt_end" ]; do sleep 0.02; pt_env=$(cat ${PT_ENV_FILE} 2>/dev/null); done
  pt_env_ok "$pt_env" || echo "[pt-browser] WARNING: the create's env never read whole; starting with what it has"`;

/** The capture hold (the comment above): the headless template's, and the headful one's, whose
 *  warm-up Chromium draws on the display, which starts before the hold (supervisor). The display
 *  server and window manager hold nothing of a browser's own (no auth, no profile, no random state
 *  a page can read), so the image keeps them running and a restored headful browser starts only
 *  Chromium, as a headless one does. A headful builder waits up to 60 s for the display and stops
 *  waiting for a warm-up Chromium that died; it is marked ready either way, and says so loudly when
 *  the warm-up never answered: that image lacks only the warm page cache and still restores, while
 *  refusing it would abort the capture, and three aborts set the shared template's capture to
 *  'none' (seedBaker.ts), a cold boot for every headful create. The kernel makes its boot_id on
 *  first read; the hold reads it before the image is taken, so every copy of one image shares it
 *  (giga browsers.humanoid_day pairs restores by it). Each supervisor sources its hold from the
 *  guest bundle (guestScripts). */
const HOLD_WAIT_FOR_DISPLAY = WAIT_FOR_DISPLAY.replace('[ $n -ge 100 ]', '[ $n -ge 600 ]');
const L_READY = `  : >${CAPTURE_READY}\n`;
const WARM_ANSWERED = `  w=; curl -sf -m 1 http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1 && w=1\n`;
const READY_IF_WARM = `  [ -n "$w" ] || echo "[pt-browser] WARNING: warm-up never answered"\n  cat /proc/sys/kernel/random/boot_id >/dev/null\n  : >${CAPTURE_READY}\n`;
function captureHold(display: boolean): string {
  return `if [ -n "$${CAPTURE_ENV}" ]; then
  mkdir -p ${WARM_PROFILE} && chown -h kernel:kernel ${WARM_PROFILE}
${display ? `${HOLD_WAIT_FOR_DISPLAY}\n  DISPLAY=${X_DISPLAY} ` : '  '}${AS_BROWSER} /usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=${WARM_PROFILE} ${CHROMIUM_START_URL} &
  c=$! i=0
  until curl -sf -m 1 http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1 ${display ? '|| ! kill -0 $c 2>/dev/null ' : ''}|| [ $i -ge 600 ]; do sleep 0.1; i=$((i + 1)); done
${display ? WARM_ANSWERED : ''}  kill -9 $c
  for d in /proc/[0-9]*; do
    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "\${d#/proc/}" 2>/dev/null;; esac
  done
  rm -rf ${WARM_PROFILE}
  mkfifo ${CAPTURE_GO}
${display ? READY_IF_WARM : L_READY}  bash -c 'exec 4<>${CAPTURE_GO}; while :; do read -r -t 0.02 -u 4 _ && break; while read -r l; do case $l in *${START_ENV}=*) break 2;; esac; done <${PT_ENV_FILE}; done' 2>/dev/null
  rm -f ${CAPTURE_GO}
  . $R/env-wait.sh
  while IFS= read -r l; do case $l in PT_BROWSER_*=*) export "$l";; esac; done <<PTENV
$pt_env
PTENV
  echo "[pt-browser] restored from the template image; starting a fresh Chromium"
fi
`;
}
/** A supervisor's display (headful) and capture hold, as files of the guest bundle (brotli, then
 *  base64) that it sources from the run directory, which is root's and made afresh at every start:
 *  inline, they put the headful entrypoint over the cap it had then (TEMPLATE_CMD_MAX, 16384
 *  characters) once the restricted-CDP policy joined it, and the headless one too once its template
 *  became a spec build (which writes the entrypoint as one Containerfile line). A global template's
 *  cap is TEMPLATE_ENTRYPOINT_MAX_GLOBAL now, its spec line SPEC_LINE_MAX_BYTES. Sourced, the
 *  hold's exports reach the supervisor as inline. */
const guestScripts = (display: boolean, capture: boolean): Record<string, string> => ({
  ...(display ? { 'display.sh': HEADFUL_DISPLAY } : {}), ...(capture ? { 'hold.sh': captureHold(display) } : {}),
});

/**
 * What the template runs instead of the image's entrypoint (which starts a display server,
 * dbus, an audio server, a WebDriver server and an HTTP API that runs commands as root, none of
 * which a headless CDP browser needs). Two things run as the image's unprivileged user, and one as root:
 *
 * - Chromium, restarted within a second of exiting. What is left of an earlier one is killed
 *   and its profile lock removed first. Open tabs are lost either way.
 * - The CDP proxy (CDP_PROXY_JS), restarted on its own: it holds no state, so its restart
 *   costs no tab.
 * - For a browser created with web_bot_auth, once the create has written its config: the
 *   request signer (webBotAuthGuest.ts), as root so Chromium's user cannot read the config,
 *   restarted on its own. It exits when Chromium does and follows the new one.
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
 * The loops are shells, which the guard never picks; nor does it pick the headful browser's
 * display server or window manager (pt-guard.sh spared), so the display outlives a tab's kill.
 *
 * Root writes only into paths the browser user cannot have redirected: the run directory is made
 * afresh and stays root's (the proxy only reads from it), a symlink put where the profile goes is
 * removed, and ownership is set with `chown -h`.
 *
 * Chromium's log goes to the app log, which is copied aside and truncated past LOG_CAP_BYTES.
 * The headful browser's adds its display (HEADFUL_DISPLAY) and starts Chromium on it.
 *
 * Every Chromium starts on CHROMIUM_START_URL (about:blank), never its New Tab page. A restricted
 * browser's managed policy (RESTRICTED_POLICY_FILE) is written before Chromium first starts, once
 * the env is known (after the capture hold for a guest restored from the template's image). The CDP
 * proxy keeps a page open from then on (guest/cdp-proxy.cjs, part 5).
 *
 * Each Chromium start reads the browser's launch settings (LAUNCH_DIR): its extra flags and env,
 * and, for a browser with a proxy, starts the proxy forwarder as `nobody` first (once; it is
 * restarted on its own when it exits). A browser without them starts as before. They come after
 * the fingerprint's switches and TZ, so they win; a browser with a fingerprint gets none for its
 * languages or timezone (service.ts setUpProxy), only the proxy's own.
 */
function supervisor(flags: readonly string[], fingerprintFlags: string, display: boolean, capture: boolean): string {
  return `exec >>${APP_LOG} 2>&1
R=${RUN_DIR} L=${LAUNCH_DIR}
${DROP_IMAGE_CA}
rm -rf $R; [ -L ${PROFILE_DIR} ] && rm -f ${PROFILE_DIR}
[ -L ${WBA_DIR} ] && rm -f ${WBA_DIR}
mkdir -p ${PROFILE_DIR} $R $L ${WBA_DIR} || exit 1
chmod 711 $L
chmod 700 ${WBA_DIR}
echo ${guestBundle(flags, guestScripts(display, capture))} | base64 -d | node -e "const fs=require('fs'),f=JSON.parse(require('zlib').brotliDecompressSync(fs.readFileSync(0)));for(const k in f)fs.writeFileSync(process.argv[1]+'/'+k,f[k])" $R || exit 1
sh $R/policy.sh
mkfifo $R/tick
chown -h kernel:kernel ${HOME_DIR} ${PROFILE_DIR} || exit 1
bash $R/watch.sh logs &
(while :; do
  if [ -f ${WBA_CONFIG} ]; then rm -f ${WBA_READY}; node $R/wba-signer.js ${WBA_CONFIG} ${WBA_READY}; fi
  sleep 1
done) &
${display ? `. $R/display.sh\n` : ''}${capture ? `. $R/hold.sh\n` : ''}${WRITE_RESTRICTED_POLICY}(while :; do
  ${AS_BROWSER} node $R/cdp-proxy.js
  echo "[pt-browser] the CDP proxy exited ($?); starting it again"
  sleep 0.5
done) &
while :; do
  for d in /proc/[0-9]*; do
    case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "\${d#/proc/}" 2>/dev/null;; esac
  done
  rm -f ${PROFILE_DIR}/Singleton*
  if [ -f $L/upstream.json ] && ! kill -0 "$fw" 2>/dev/null; then
    (while :; do
      setpriv --reuid=nobody --regid=nogroup --clear-groups -- node $R/fwd.js serve $L/upstream.json
      echo "[pt-browser] the proxy forwarder exited ($?); starting it again"
      sleep 0.5
    done) &
    fw=$!
  fi
  x=$${LAUNCH_FLAGS_ENV}; [ -f $L/flags ] && x=$(cat $L/flags)
  e=; [ -f $L/env ] && e=$(cat $L/env)
${display ? `${WAIT_FOR_DISPLAY}\n  DISPLAY=${X_DISPLAY} ` : '  '}TZ="\${PT_BROWSER_TZ:-UTC}" env $e ${AS_BROWSER} /usr/bin/chromium $(cat $R/chromium.flags) ${CHROMIUM_START_URL} ${fingerprintFlags} $x &
  c=$!
  bash $R/watch.sh $c &
  w=$!
  wait $c
  echo "[pt-browser] Chromium exited ($?); starting it again"
  kill $w 2>/dev/null
  sleep 1
done`;
}

export const BROWSER_SUPERVISOR = supervisor(CHROMIUM_FLAGS, FINGERPRINT_FLAGS, false, true);
/** The headful browser's: the same, plus its display, and Chromium drawing on it. */
export const HEADFUL_SUPERVISOR = supervisor(HEADFUL_FLAGS, HEADFUL_FINGERPRINT_FLAGS, true, true);

/** The build writes an explicit entrypoint into the guest as `exec sh -c "<entrypoint>"`
 *  (infra/scripts/template-from-docker.sh), so the script goes in escaped for double quotes. */
export const forDoubleQuotes = (s: string) => s.replace(/[\\"$`]/g, '\\$&');

/** Everything that goes into the template. Any change to it is a new template (below). A spec
 *  build (POST /v1/templates/from-spec): the pinned image and one step on it, the desktop's fonts
 *  (DESKTOP_FONTS_STEP). The host hands the entrypoint to the same template-from-docker.sh as an
 *  image build. That route reads the capture condition as capture_condition only. */
const BROWSER_RECIPE = {
  base_image: BROWSER_IMAGE,
  steps: [DESKTOP_FONTS_STEP],
  entrypoint: forDoubleQuotes(BROWSER_SUPERVISOR),
  default_cpu: BROWSER_SANDBOX.cpu,
  default_ram_mb: BROWSER_SANDBOX.ram_mb,
  default_disk_gb: BROWSER_SANDBOX.disk_gb,
  size_mb: 4096,
  // Stateful: each host boots the template once and keeps that VM's memory once it is held
  // before the CDP proxy and Chromium (captureHold); a create restores it instead of booting.
  // The headful template is captured the same way (HEADFUL_RECIPE).
  capture: 'stateful',
  capture_condition: { cmd: `test -f ${CAPTURE_READY}`, timeoutSec: 300 },
  capture_env: { [CAPTURE_ENV]: '1' },
} as const;

/** Every browser template's name starts with one of these, whatever its recipe: the current
 *  prefix, then the one before it, whose ready template serves creates until the current one
 *  is built (service.ts readyTemplateId). */
export const BROWSER_TEMPLATE_PREFIXES = ['browser-', 'steel-browser-'] as const;

/** The per-sandbox env a create passes for a template of this name, besides the fingerprint's.
 *  The current images take only START_ENV, which releases a browser restored from the template's
 *  image (captureHold); everything else is in the recipe. The previous image, whose ready template serves creates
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

/** Body for POST /v1/templates/from-spec (global, admin only). */
export const BROWSER_TEMPLATE_BUILD = { global: true, name: BROWSER_TEMPLATE, ...BROWSER_RECIPE } as const;

/** The headful template: its own image and supervisor, the same sandbox shape, built from the
 *  image as it is (POST /v1/templates/from-image). Bigger than the headless one: 2.67 GB
 *  unpacked against 2.21 GB and its 163 MB of fonts. */
const HEADFUL_RECIPE = {
  image: HEADFUL_IMAGE,
  entrypoint: forDoubleQuotes(HEADFUL_SUPERVISOR),
  default_cpu: HEADFUL_SANDBOX.cpu,
  default_ram_mb: HEADFUL_SANDBOX.ram_mb,
  default_disk_gb: HEADFUL_SANDBOX.disk_gb,
  size_mb: 5120,
  // Stateful like the headless template: each host boots it once, holds it before Chromium with
  // the display already up (captureHold), and a create restores that memory image instead
  // of booting. A cold boot took 6-7 s per create on Dev, 60 s on a host's first (2026-12-03).
  capture: 'stateful',
  capture_condition: { cmd: `test -f ${CAPTURE_READY}`, timeoutSec: 300 },
  capture_env: { [CAPTURE_ENV]: '1' },
} as const;

/** Every headful template's name starts with this. It matches none of BROWSER_TEMPLATE_PREFIXES
 *  (a LIKE 'browser-%' never sees it), so a headful template never serves a headless create as
 *  its "previous" template, nor the other way round. */
export const HEADFUL_TEMPLATE_PREFIXES = ['headful-browser-'] as const;

export const HEADFUL_TEMPLATE = `${HEADFUL_TEMPLATE_PREFIXES[0]}${HEADFUL_IMAGE.split('@sha256:')[1].slice(0, 8)}-${
  createHash('sha256').update(JSON.stringify(HEADFUL_RECIPE)).digest('hex').slice(0, 8)}`;

export const HEADFUL_TEMPLATE_BUILD = { global: true, name: HEADFUL_TEMPLATE, ...HEADFUL_RECIPE } as const;

/** Everything a create of one kind needs: the template it runs on, the names an earlier recipe
 *  of that kind had, the build body and the templates route it goes to, and the sandbox size. */
export const BROWSER_KINDS = {
  headless: { template: BROWSER_TEMPLATE, prefixes: BROWSER_TEMPLATE_PREFIXES, build: BROWSER_TEMPLATE_BUILD, route: '/from-spec', sandbox: BROWSER_SANDBOX },
  headful: { template: HEADFUL_TEMPLATE, prefixes: HEADFUL_TEMPLATE_PREFIXES, build: HEADFUL_TEMPLATE_BUILD, route: '/from-image', sandbox: HEADFUL_SANDBOX },
} as const satisfies Record<BrowserKind, unknown>;

/** The kind a browser is, read off its sandbox's template name. */
export const kindOfTemplate = (name: string | null | undefined): BrowserKind =>
  name?.startsWith(HEADFUL_TEMPLATE_PREFIXES[0]) ? 'headful' : 'headless';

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
    RELEASE_HOLD + `exec node -e "const end=Date.now()+${s * 1000};`
    + 'const f=()=>{let done=0;'
    + `const w=new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/');`
    + 'const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}'
    + `if(t){console.log(t);process.exit(0)}Date.now()<end?setTimeout(f,${CDP_PROBE_POLL_MS}):process.exit(1)};`
    + 'const k=setTimeout(()=>fin(),2000);'
    + "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&JSON.stringify(r.result))};'
    + 'w.onerror=w.onclose=()=>fin()};f()"'];
}

/** A browser restored from the template's image: releases the hold, then waits until the CDP
 *  proxy listens on BROWSER_PORT (its LISTEN row in /proc/net/tcp), up to `waitS`; exits 1 if it
 *  does not. Chromium may still be starting then: the proxy holds an upgrade until it answers. */
export function proxyListeningCmd(waitS: number): string[] {
  const n = Math.max(1, Math.ceil(waitS * 50));
  const port = BROWSER_PORT.toString(16).toUpperCase().padStart(4, '0');
  return ['sh', '-c', RELEASE_HOLD
    + `i=0; while [ $i -lt ${n} ]; do grep -q ':${port} 00000000:0000 0A ' /proc/net/tcp && exit 0; i=$((i + 1)); sleep 0.02; done; exit 1`];
}

/** A probe answered when it exited 0 and printed the browser's version object. */
/** For a create with web_bot_auth, after the config is written: waits until the signer
 *  intercepts (it looks for the config every second), up to `waitS`. Exits 1 if it does not. */
export function wbaReadyCmd(waitS: number): string[] {
  const n = Math.max(1, Math.ceil(waitS * 10));
  return ['sh', '-c', `i=0; while [ $i -lt ${n} ]; do [ -f ${WBA_READY} ] && exit 0; i=$((i + 1)); sleep 0.1; done; exit 1`];
}

/** For a create with cdp_access "restricted": the managed policy (restrictedPolicy), written by
 *  the create as root as well as by the supervisor. A guest restored from the template's image
 *  whose hold a probe released before the host wrote the create's env never had CDP_ACCESS_ENV, so
 *  its supervisor wrote none. One argv, no shell parsing of the policy: a temporary file moved into
 *  place, root's and 0644. */
export function writeRestrictedPolicyCmd(): string[] {
  return ['sh', '-c', 'mkdir -p "$1" && printf %s "$2" >"$3.new" && chown root:root "$3.new" && chmod 644 "$3.new" && mv -f "$3.new" "$3"',
    'restricted-policy', RESTRICTED_POLICY_FILE.replace(/\/[^/]+$/, ''), JSON.stringify(restrictedPolicy(CHROMIUM_CDP_PORT)), RESTRICTED_POLICY_FILE];
}

/** Chromium reads its managed policy only when it starts (measured, Chrome for Testing 159: a
 *  policy written 2 s or 8 s after the start was not applied within 60 s). A restricted create whose
 *  proof finds the policy not in force kills Chromium, and the supervisor starts it again (within
 *  a second) with the policy in place. The CDP proxy proves the policy again for the new one. */
export const RESTART_CHROMIUM_CMD: string[] = ['sh', '-c',
  'for d in /proc/[0-9]*; do case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) kill -9 "${d#/proc/}" 2>/dev/null;; esac; done; exit 0'];

/** For a create with cdp_access "restricted", once the filter and the policy are written: the
 *  browser's proof, from inside the guest. First Chromium itself, on its own DevTools port: a hidden
 *  tab sent to that port and to file:// must be blocked by policy (exits 4 at once when either
 *  loads: the policy is not in force). Then a client of the proxy asks Storage.getCookies beside
 *  Browser.getVersion and must get the filter's refusal and the version (exits 3 at once when the
 *  cookies come back; the proxy answers no client before it has proven the policy itself). Exits 0
 *  when both hold, 1 when no connection is made in `waitS`. Never prints what it was sent. The
 *  ports are the script's first statement, so a test can point it elsewhere. */
export function restrictedCdpProbeCmd(waitS: number): string[] {
  const s = Math.max(1, Math.ceil(waitS));
  const js = `const P=${BROWSER_PORT},C=${CHROMIUM_CDP_PORT};const end=Date.now()+${s * 1000};`
    + 'const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));'
    // 1. The policy, on Chromium's own port.
    + 'const policy=(url)=>new Promise((res)=>{const w=new WebSocket(url);let id=0,t=null;const pend=new Map();'
    + 'const done=(v)=>{try{if(t)w.send(JSON.stringify({id:++id,method:"Target.closeTarget",params:{targetId:t}}))}catch{}setTimeout(()=>{try{w.close()}catch{}},100);res(v)};'
    + 'const k=setTimeout(()=>done(null),8000);'
    + 'const call=(method,params,sessionId)=>new Promise((r)=>{const i=++id;pend.set(i,r);w.send(JSON.stringify({id:i,method,params,...(sessionId?{sessionId}:{})}))});'
    + 'w.onmessage=(m)=>{let x;try{x=JSON.parse(m.data)}catch{return}const r=pend.get(x.id);if(r){pend.delete(x.id);r(x)}};'
    + 'w.onerror=w.onclose=()=>{clearTimeout(k);done(null)};'
    + 'w.onopen=async()=>{let c=await call("Target.createTarget",{url:"about:blank",hidden:true,background:true});'
    + 'if(c.error)c=await call("Target.createTarget",{url:"about:blank",background:true});t=c.result&&c.result.targetId;'
    + 'const a=t?await call("Target.attachToTarget",{targetId:t,flatten:true}):null;const s=a&&a.result&&a.result.sessionId;if(!s){clearTimeout(k);return done(null)}'
    + 'call("Runtime.runIfWaitingForDebugger",{},s);let ok=true;'
    + 'for(const u of["http://127.0.0.1:"+C+"/json/version","file:///"]){const n=await call("Page.navigate",{url:u},s);'
    + 'if(!n.result||n.result.errorText!=="net::ERR_BLOCKED_BY_ADMINISTRATOR")ok=false}clearTimeout(k);done(ok)}});'
    // 2. A client of the proxy: the cookies refused, the version answered.
    + 'const proxy=()=>new Promise((res)=>{let done=0;const w=new WebSocket("ws://127.0.0.1:"+P+"/");'
    + 'const fin=(c)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}res(c)};'
    + 'const k=setTimeout(()=>fin(1),5000);const got={};'
    + "w.onopen=()=>{w.send(JSON.stringify({id:1,method:'Storage.getCookies'}));w.send(JSON.stringify({id:2,method:'Browser.getVersion'}))};"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(!r||!r.id)return;got[r.id]=r;if(!got[1]||!got[2])return;'
    + 'const refused=!!got[1].error&&/cdp_access "restricted"/.test(String(got[1].error.message));'
    + 'fin(refused&&got[2].result&&got[2].result.product?0:refused?1:3)};'
    + 'w.onerror=w.onclose=()=>fin(1)});'
    + '(async()=>{for(;;){let v=null;try{v=await(await fetch("http://127.0.0.1:"+C+"/json/version")).json()}catch{}'
    + 'const ok=v&&v.webSocketDebuggerUrl?await policy(v.webSocketDebuggerUrl):null;if(ok===false)process.exit(4);if(ok)break;'
    + `if(Date.now()>end)process.exit(1);await sleep(${CDP_PROBE_POLL_MS})}`
    + `for(;;){const c=await proxy();if(c===0||c===3)process.exit(c);if(Date.now()>end)process.exit(1);await sleep(${CDP_PROBE_POLL_MS})}})()`;
  return ['sh', '-c', 'exec node -e "$1"', 'restricted-cdp-probe', js];
}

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
