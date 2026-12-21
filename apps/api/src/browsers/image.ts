// Every fact about the browser we run, in one place: the pinned browser image
// (headless Chromium for Testing on Ubuntu, Apache-2.0), what of it the guest
// starts, how it is packaged as a template, how its sandbox is sized, and how we
// tell that Chromium is up. A rig finding that changes any of these is a change
// to this file only.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from 'node:zlib';
import { GUEST_CONTRACT } from '../guestContract';
import { FONT_SETS, FONTS_ENV, SYSTEM_FONT, windowsFontConfig } from './fontPersona';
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
/** Ubuntu's archive, for jammy's release pocket only: frozen since jammy's release (2022), so every package there
 *  is the very file the snapshot's jammy pocket serves (same version, same hash in the signed indexes), and apt
 *  fetches it from whichever answers. The snapshot answered 503 to most font fetches for 40+ min on Prod
 *  2026-12-10 (22:53-23:35 UTC) and the headless template's build could not finish. -updates and -security stay
 *  on the snapshot alone: those pockets move, so only the pin keeps their versions the headful image's. */
const UBUNTU_RELEASE_POCKET = 'http://archive.ubuntu.com/ubuntu';

/** The headless template's one build step: those fonts, then fc-cache as the headful image runs it.
 *  apt reads only the snapshot and, for jammy's frozen release pocket, Ubuntu's archive (a sources list of
 *  its own; the image's lists, an Envoy repository among them, are not read), fails on any fetch that fails
 *  and retries each ten times, backing off up to 60 s (the snapshot's 503s come in runs). The image keeps every package apt fetches (its apt
 *  config), so they, the lists and the sources list are removed: the template grows by the fonts
 *  alone (163 MB unpacked). The snapshot serves about 0.9 MB/s here, so the build takes about 7
 *  minutes more (a dev box). With it, the pinned headless image's fonts (files and families, as
 *  fc-list names them) are the headful image's, and its Chromium finds the same 51 of 60
 *  (2026-12-03). In the build, not the entrypoint: nothing is fetched at boot, and the
 *  entrypoint's cap (TEMPLATE_CMD_MAX) is not touched. */
const DESKTOP_FONTS_STEP = {
  op: 'run',
  cmd: `export DEBIAN_FRONTEND=noninteractive S=${UBUNTU_SNAPSHOT} && mkdir -p /tmp/pt-fonts && printf 'deb %s jammy main universe\\n`
    + `deb %s jammy-updates main universe\\ndeb %s jammy-security main universe\\ndeb ${UBUNTU_RELEASE_POCKET} jammy main universe\\n' $S $S $S >/tmp/pt-fonts/fonts.list && `
    + `A='-o Dir::Etc::SourceList=/dev/null -o Dir::Etc::SourceParts=/tmp/pt-fonts -o Acquire::Retries=10 -o Acquire::Retries::Delay::Maximum=60' && `
    + `apt-get $A update --error-on=any && apt-get $A install -y --no-install-recommends ${DESKTOP_FONT_PACKAGES.join(' ')} && `
    + 'rm -r /tmp/pt-fonts && apt-get clean && rm -rf /var/lib/apt/lists/* && fc-cache -f',
} as const;

/** TigerVNC's X server, the headful browser's display (HEADFUL_DISPLAY): Ubuntu jammy-updates'
 *  package, fetched from Ubuntu's snapshot service and checked by its sha256, so the build gets
 *  these bytes or fails. Only Xtigervnc is taken out of it: every library it needs is already in
 *  the headful image (apt's plan on a fresh guest added only perl, for the tigervncserver wrapper,
 *  which is not used), and `ldd` proves it in the build. 1.12.0, measured on Dev for the live view
 *  (docs/internal/browser-live-view-display.md). */
const TIGERVNC_POOL = 'pool/universe/t/tigervnc/tigervnc-standalone-server_1.12.0+dfsg-4ubuntu0.22.04.1_amd64.deb';
const TIGERVNC_DEB = {
  /** The snapshot first; Ubuntu's archive if the snapshot fails (it answered 500, 502 and 503
   *  between successes on Dev, 2026-12-04). The checksum makes either the same bytes. */
  urls: [`${UBUNTU_SNAPSHOT}/${TIGERVNC_POOL}`, `http://archive.ubuntu.com/ubuntu/${TIGERVNC_POOL}`],
  sha256: '1a232f6a8b584a46dd9e86e0576a659f63d07fdcb0324118165a7fccbaecad01',
} as const;

/** A browser is headless (the default) or headful: a real Chromium window on a virtual display. */
export type BrowserKind = 'headless' | 'headful';

/** The CDP endpoint clients reach through the edge. The only port exposed, and only privately. */
export const BROWSER_PORT = 3000;
/** A headful browser's display stream, on the same port (guest/screen.cjs): a WebSocket carrying
 *  RFB, opened by the control plane for a live link only (liveRelay.ts, rfbScope.ts). */
export const SCREEN_PATH = '/.pt/screen';

/** Inside the default org caps. */
export const BROWSER_SANDBOX = { cpu: 2, ram_mb: 2048, disk_gb: 10 } as const;
/** The headful browser's sandbox: the same, measured to fit. The display costs about 80 MiB:
 *  Xvfb about 66 MiB PSS (its 1920x1080x24 framebuffer included; Xtigervnc, which replaced it,
 *  holds the same framebuffer) and openbox 10 MiB, with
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
export const CHROMIUM_CDP_PORT = 9222;
const RUN_DIR = '/run/pt-browser';
/** Per-browser launch settings, written by the control plane (browsers/proxy.ts) and read by the
 *  supervisor at each Chromium start. Root's, on the root disk so a pause or a cold boot keeps it:
 *  `flags` (more Chromium flags, one line), `env` (TZ= and LANG= for Chromium, one line), `upstream.json` (the proxy
 *  forwarder's config with the upstream's credentials, owned by `nobody` alone). */
export const LAUNCH_DIR = '/var/lib/pt-browser-launch';
/**
 * List steps: a feature that changes Chromium's switches for some browsers only does it with a guest file
 * `flags-<name>.sh` (listStep), which the supervisor sources after it picks the shipped list for the
 * browser ($cf: chromium.flags, or the camouflage wave's). A step whose condition holds writes that list,
 * changed by its own sed script, beside it as `<name>-<list>` and points $cf at the copy; Chromium starts
 * from whatever $cf names last. Steps read only their own env and change different switches, so any set
 * of them composes, in any order, and a browser with none starts from the shipped list, byte for byte.
 * LIST_STEP_ENVS holds the env each step reads: a create with one of them set never takes a live image
 * (service.ts liveEligible guestSteps), whose Chromium was started from the shipped list.
 */
export const LIST_STEPS: Record<string, string> = {};
export const LIST_STEP_ENVS = new Set<string>();
export function listStep(name: string, env: string, when: string, sedScript: string): void {
  if (!/^[a-z]+$/.test(name) || sedScript.includes("'")) throw new Error(`list step ${name}: a lowercase name, and a sed script without a single quote`);
  LIST_STEPS[`flags-${name}.sh`] = `${when} && sed '${sedScript}' $R/$cf >$R/${name}-$cf && cf=${name}-$cf\n`;
  LIST_STEP_ENVS.add(env);
}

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
/** Browser action speed (config.ts browserActionSpeedEnabled): '1' in a create's env turns on the CDP
 *  proxy's part 9 (guest/cdp-proxy.cjs), read at each client: from the proxy's env (a guest restored
 *  from the template's image exports it before the proxy starts, CAPTURE_HOLD), or for a live image,
 *  whose proxy keeps the builder's env, from the live-opts the release writes (LIVE_SH). */
export const ACTION_SPEED_ENV = 'PT_BROWSER_ACTION_SPEED';
/** Reduced motion (config.ts browserReducedMotionEnabled): '1' in a create's env turns on the CDP proxy's part 11
 *  (guest/cdp-proxy.cjs): every page and frame it prepares reads prefers-reduced-motion: reduce. Read where
 *  ACTION_SPEED_ENV is: the proxy's env, or for a live image the live-opts the release writes (LIVE_SH). */
export const REDUCED_MOTION_ENV = 'PT_BROWSER_REDUCED_MOTION';
/** Fast ready (config.ts browserFastReadyEnabled): '1' in a create's env turns on the CDP proxy's part 12
 *  (guest/cdp-proxy.cjs): its session finds a starting Chromium by its port every 5 ms, and a client held for
 *  Chromium goes on the moment the session is ready. Read from the proxy's env at each try and each client
 *  (a guest restored from the template's image has it once its proxy is released). Never a live image's. */
export const FAST_READY_ENV = 'PT_BROWSER_FAST_READY';
/** The same, as a file the create writes beside the launch settings (root's, 0644, on the root disk
 *  so a pause or a cold boot keeps it), which the proxy reads at each client: a guest restored from
 *  the template's image may run its proxy before the host wrote the create's env (CAPTURE_HOLD). */
export const CONSOLE_EVENTS_FILE = `${LAUNCH_DIR}/console-events`;
/** Writes CONSOLE_EVENTS_FILE, once the supervisor has made the launch directory. */
export const consoleEventsMarkCmd = (): string[] => ['sh', '-c',
  `i=0; until [ -d ${LAUNCH_DIR} ]; do i=$((i+1)); [ $i -gt 100 ] && exit 3; sleep 0.1; done; : >${CONSOLE_EVENTS_FILE} && chmod 644 ${CONSOLE_EVENTS_FILE}`];
/** In the env of a browser whose org has flags.browser_agent_compat (service.ts): the CDP proxy puts a
 *  page in front for a client's session at its first input, screenshot or screencast there, and answers
 *  an upload naming a path missing on this machine with an error (guest/cdp-proxy.cjs AGENT_COMPAT).
 *  A PT_BROWSER_ name, so a guest restored from the template's image exports it before the proxy
 *  starts (CAPTURE_HOLD). */
export const AGENT_COMPAT_ENV = 'PT_BROWSER_AGENT_COMPAT';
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
 * The back/forward cache (config.ts browserBackForwardCacheEnabled: flags.browser_bfcache, off by default, or an
 * org's browserBackForwardCache): '1' in a create's env starts Chromium without BFCACHE_OFF_SWITCH, which every list
 * carries from the image wrapper's defaults (Playwright's own launch has it too). Stock Chrome keeps the cache on, so a
 * back or forward to a page that allows it restores that page from memory (pageshow persisted, its navigation entry
 * still the first load's) instead of loading it again. Its list step (listStep 'bf') writes the chosen list without
 * that one switch beside it, and Chromium starts from that copy; the shipped lists stay as they are, byte for byte.
 * Measured on Dev (2026-12-10; 2 vCPU browsers on a Xeon E5-2640 v3 host; the third-party throughput benchmark's
 * own 50-action session, which pins a 1920x1080 viewport; 30 pairs on the same articles; the switch dropped on a
 * running browser and Chromium restarted): every back was a restore, the waitForSelector after it 402 -> 218 ms (p50),
 * actions/s 2.931 -> 3.014 (paired ratio 1.025, 95% CI 0.995-1.058) and the session's p95 21.3 -> 19.4 s; each
 * screenshot 311 -> 344 ms (p50; the cause is not isolated: Chromium ran the same 3 renderers either way). No action
 * failed (1500): Playwright over connectOverCDP followed every restore through the CDP proxy (whose contexts it reads
 * again at each document commit, a restore's included), and the camouflage reads of a restored page were a fresh
 * load's. A limited live link judges a restored document at its commit already (guest/origin-guard.cjs).
 */
export const BFCACHE_ENV = 'PT_BROWSER_BFCACHE';
export const BFCACHE_OFF_SWITCH = '--disable-back-forward-cache';
listStep('bf', BFCACHE_ENV, `[ "$${BFCACHE_ENV}" = 1 ]`, `s/ ${BFCACHE_OFF_SWITCH} / /`);

/**
 * The image's headless defaults (its wrapper's flag list at the pinned commit), less three that
 * no desktop Chrome looks like: --disable-notifications (it removes window.Notification itself),
 * and --disable-software-rasterizer without --enable-unsafe-swiftshader (together: no WebGL at
 * all; with SwiftShader allowed, WebGL renders on the CPU, and only on pages that ask for it).
 * Nor is MediaRouter in its --disable-features: with the Media Router off, a Presentation API
 * reconnect() rejects with "Error joining route: No matching route" where every Chrome says
 * "Route not found", and Fingerprint's agent reads that as a bad bot, "chromium_automation"
 * (Playwright and Puppeteer launch Chromium with it off). A stock Chrome with only that one
 * feature off got the verdict; with it on, the guest no longer did (Dev, 2026-12-03).
 * They carry its stealth settings (no AutomationControlled, hover and pointer types of a
 * desktop) and leave out the GPU. Ours on top: the profile, the DevTools port, media that may
 * autoplay with sound (as before), and fake capture devices, so enumerateDevices lists the
 * microphone, camera and speaker any desktop has (unlabelled until a page is granted them, which
 * a headless browser never is). The window, screen, languages and UA come from the fingerprint
 * (FINGERPRINT_FLAGS). IsolateSandboxedIframes is off, so a sandboxed srcdoc iframe stays in its
 * page's renderer and gets the page's init script (guest/stealth.cjs) before its own inline
 * script; in a renderer of its own, that script ran first and read Chromium's real values.
 * And --disable-infobars: Chrome for Testing shows its "only for automated
 * testing" bar above every page, headless too, which no Chrome a person uses has. The page read
 * it as 56 px less viewport for the same window (outerHeight - innerHeight 143 against Chrome's
 * 87; Dev, headless and headful, 2026-12-03).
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
    + 'IsolateSandboxedIframes,LazyFrameLoading,LensOverlay,PaintHolding,ThirdPartyStoragePartitioning,Translate',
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
 * Camouflage wave 3 (browsers.camo_wave3, off by default): a browser whose create has it on for its
 * org gets CAMO_ENV=3 in its env, and its supervisor starts Chromium with these lists instead (the
 * file chromium-camo3.flags beside chromium.flags), and its CDP proxy injects the wave-3 init script
 * (guest/stealth.cjs ptStealth3). With it off, Chromium's switches and the init script are the ones
 * every browser had before, byte for byte (image.test.ts, stealth-lies.test.ts).
 *
 * Left out of the image wrapper's list, because a page reads each of them and no desktop Chrome has
 * it (rebrowser's bot detector flags the first three; Dev, 2026-12-04, A/B on live browsers):
 *   --disable-popup-blocking: window.open with no user gesture opened a window (brotector's
 *     default mode then killed the tab's renderer: 11 of 12 runs, 0 of 3 without it). A click a
 *     client sends (Input.dispatchMouseEvent) is a gesture, and so is an evaluate with userGesture,
 *     which is how Playwright and Puppeteer evaluate: their window.open still opens.
 *   --disable-ipc-flooding-protection: 300 history.replaceState calls in a row all went through,
 *     where Chrome ignores those past 200 in 10 s.
 *   ThirdPartyStoragePartitioning (in --disable-features): a frame of a site nested in another
 *     site's read the first site's own localStorage. Chrome partitions it by the top-level site.
 *   --autoplay-policy=no-user-gesture-required: media played with sound before any gesture.
 *     Chrome's own policy plays it muted, or after a gesture (a click, an evaluate with userGesture).
 *   --hide-scrollbars (headless): a scrollbar 0 px wide (Chrome's on Linux: 15 px). Viewport
 *     screenshots keep their size; a full-page one of a page that scrolls is 15 px narrower, as a
 *     headful browser's always was.
 * And WebMCPTesting in --enable-features: it put ModelContext and WebMCPEvent on every page, which
 * Chrome 155 has only behind an origin trial (runtime_enabled_features.json5: "experimental"). A
 * page that holds the trial's token still gets them. DevToolsWebMCPSupport stays: a page sees
 * nothing of it, and the WebMCP CDP domain (which restricted CDP allows, cdp-filter.cjs) answers
 * with or without either (Chrome for Testing 155, 2026-12-04).
 *
 * Camouflage wave 4 (browsers.camo_wave4, off by default) is wave 3 and more: CAMO_ENV=4 starts
 * Chromium with wave 3's switch lists, the fingerprint is wave 3's draw, and the CDP proxy
 * (guest/cdp-proxy.cjs clientNames) and the init script (stealth.cjs, its wave-4 part) add theirs.
 * With CAMO_ENV unset or 3, both are what they were without wave 4, byte for byte.
 */
export const CAMO_ENV = 'PT_BROWSER_CAMO';
const CAMO3_DROPPED = new Set(['--disable-popup-blocking', '--disable-ipc-flooding-protection', '--autoplay-policy=no-user-gesture-required', '--hide-scrollbars']);
const camo3 = (flags: readonly string[]) => flags.filter((f) => !CAMO3_DROPPED.has(f)).map((f) =>
  f.startsWith('--disable-features=') ? `--disable-features=${f.slice(19).split(',').filter((x) => x !== 'ThirdPartyStoragePartitioning').join(',')}`
    : f.startsWith('--enable-features=') ? `--enable-features=${f.slice(18).split(',').filter((x) => x !== 'WebMCPTesting').join(',')}` : f);
export const CHROMIUM_FLAGS_CAMO3 = camo3(CHROMIUM_FLAGS);
export const HEADFUL_FLAGS_CAMO3 = camo3(HEADFUL_FLAGS);

/**
 * The lean launch (flags.browser_lean_launch, off by default; an org's browserLeanLaunch, config.ts
 * browserLeanLaunchEnabled): Chromium switches that cut its own work at each start and that no page can
 * read. A browser whose create has it gets LEAN_ENV=1 in its env, and its list step (listStep 'lean') writes
 * the switch list the supervisor picked with these features off beside it, for Chromium to start from.
 * Without it Chromium gets the switches it had before, byte for byte.
 *
 * LEAN_DISABLED_FEATURES: the omnibox's popups as WebUI pages (the classic one and the AI Mode one). Each
 * Chromium start loads both into a renderer of their own, chrome://omnibox-popup.top-chrome/ and its
 * omnibox_popup_aim.html, for an address bar no client of a headless browser ever types into; with them
 * off, no top-chrome WebUI renderer runs at all (Chrome for Testing 155 on Dev, 2026-12-09: /json/list
 * shows only the page, and no process has --top-chrome-webui). A person typing in a headful browser's
 * address bar (a live link) gets Chromium's own native popup instead. A page sees nothing of either: it
 * is browser UI, outside every page, and the fingerprint (switches a page reads, the init script) is
 * untouched. Measured on Dev (2026-12-09, restores of this template's capture, 2 vCPU, Xeon E5/E3 v3 hosts,
 * alternated): Chromium's own CPU in the first 10 s of a start 2260 -> 1720 ms p50 (n 10 and 9), 11 -> 10
 * processes; the WebUI renderer it drops held 63 MB PSS (140 MB RSS) of the browser's 2 GB.
 */
export const LEAN_ENV = 'PT_BROWSER_LEAN';
export const LEAN_DISABLED_FEATURES = ['WebUIOmniboxPopup', 'WebUIOmniboxAimPopup'] as const;
const lean = (flags: readonly string[]) => {
  if (!flags.some((f) => f.startsWith('--disable-features='))) throw new Error('lean: no --disable-features= switch to add to');
  return flags.map((f) => (f.startsWith('--disable-features=') ? `${f},${LEAN_DISABLED_FEATURES.join(',')}` : f));
};
export const CHROMIUM_FLAGS_LEAN = lean(CHROMIUM_FLAGS);
export const CHROMIUM_FLAGS_CAMO3_LEAN = lean(CHROMIUM_FLAGS_CAMO3);
export const HEADFUL_FLAGS_LEAN = lean(HEADFUL_FLAGS);
export const HEADFUL_FLAGS_CAMO3_LEAN = lean(HEADFUL_FLAGS_CAMO3);
for (const f of [...CHROMIUM_FLAGS_LEAN, ...HEADFUL_FLAGS_CAMO3_LEAN]) if (/[\s*?[\]'"$`\\]/.test(f)) throw new Error(`switch not safe unquoted: ${f}`);
listStep('lean', LEAN_ENV, `[ "$${LEAN_ENV}" = 1 ]`, `s/--disable-features=[^ ]*/&,${LEAN_DISABLED_FEATURES.join(',')}/`);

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
 * The unlocked browser (flags.browser_unlocked, off by default; an org's browserUnlocked, browsers/unlocked.ts
 * browserUnlockedFor). Each browser is a single-tenant Cloud Hypervisor VM, so some of Chromium's own
 * isolation inside it duplicates the VM's and costs CPU and memory on a 2 vCPU guest. A browser whose create
 * has it gets UNLOCKED_ENV=1 in its env, and its list step (listStep 'unlocked') writes the switch list the
 * supervisor picked, changed by UNLOCKED_SWITCHES, beside it for Chromium to start from. Never for a
 * restricted browser: the step also refuses it when the env names CDP_ACCESS_ENV, and the create
 * never asks for it for a restricted, sealed, credentialed, profiled or CAPTCHA-solving browser, nor a warm
 * pool's fill (browsers/unlocked.ts): there the in-VM layers keep secrets from the pages a client drives.
 * Without it, Chromium gets the switches it had before, byte for byte. The create records it on the row
 * (browsers.unlocked_at), and a load-profile into such a browser is refused (409 browser_unlocked): a full
 * profile's load restarts Chromium under the same env, so the profile's sessions would run unlocked.
 *
 * What a page could tell, and the grant accepts: with site isolation off, a page that embeds a frame of
 * another site it controls shares a renderer's main thread with it, so that frame's busy loop stalls the
 * page's own timers, which desktop Chrome (a renderer per site) would not show.
 *
 * Kept: site isolation off (--disable-site-isolation-trials, and IsolateOrigins and site-per-process in
 * --disable-features): the frames of different sites share renderer processes again, as on Chrome's
 * low-memory Android devices. Measured on Dev (2026-12-09, 2 vCPU, Xeon E5-2640 v3; the switches put on a
 * running browser and Chromium restarted): a page with six cross-site iframes loads in 878 ms against
 * 1238 (p50, n 9 and 10), Chromium spends 1690 ms of CPU on it against 2350, with 2 renderers against 9
 * and 423 MB of PSS against 494. The third-party throughput loop (Wikipedia, no cross-site frame) does
 * not move (paired task ratio 1.015, 95% CI 0.965-1.074, 20 pairs). A page reads nothing of it: the
 * camouflage checks' own reads (waves 3 and 4: toString frames, lies, scrollbar, autoplay, WebGL limits,
 * cores, the gzip OS byte, a client's stack frames) and navigator, screen, canvas and permission reads are
 * a browser's own without it, its drawn GPU being each browser's own.
 *
 * Measured and left out, on the same loop and host (20 pairs each; Chromium's CPU in a start's first 10 s,
 * n 8): --no-zygote (loop ratio 1.042, start CPU 1440 -> 1585 ms: each child initializes from scratch);
 * Safe Browsing and the other network-side checks off by policy (loop 1.029, start 1440 -> 1415); the guest
 * CDP proxy bypassed (loop 22% slower without its screenshot and context handling, and the fingerprint is
 * the proxy's: a page read the guest's real GPU, cores and platform and the client's own stack frames);
 * the ICMP keepalive stopped (loop 1.020; 1.9% of a vCPU, but it holds off a virtio-net RX stall).
 */
export const UNLOCKED_ENV = 'PT_BROWSER_UNLOCKED';
export const UNLOCKED_SWITCHES = { add: ['--disable-site-isolation-trials'], disableFeatures: ['IsolateOrigins', 'site-per-process'] } as const;
const unlocked = (flags: readonly string[]) => {
  if (!flags.some((f) => f.startsWith('--disable-features='))) throw new Error('unlocked: no --disable-features= switch to add to');
  return [...flags.map((f) => (f.startsWith('--disable-features=') ? `${f},${UNLOCKED_SWITCHES.disableFeatures.join(',')}` : f)), ...UNLOCKED_SWITCHES.add];
};
export const CHROMIUM_FLAGS_UNLOCKED = unlocked(CHROMIUM_FLAGS);
export const CHROMIUM_FLAGS_CAMO3_UNLOCKED = unlocked(CHROMIUM_FLAGS_CAMO3);
export const HEADFUL_FLAGS_UNLOCKED = unlocked(HEADFUL_FLAGS);
export const HEADFUL_FLAGS_CAMO3_UNLOCKED = unlocked(HEADFUL_FLAGS_CAMO3);
for (const f of [...CHROMIUM_FLAGS_UNLOCKED, ...HEADFUL_FLAGS_CAMO3_UNLOCKED]) if (/[\s*?[\]'"$`\\]/.test(f)) throw new Error(`switch not safe unquoted: ${f}`);
listStep('unlocked', UNLOCKED_ENV, `[ "$${UNLOCKED_ENV}" = 1 ] && [ -z "$${CDP_ACCESS_ENV}" ]`,
  `s/--disable-features=[^ ]*/&,${UNLOCKED_SWITCHES.disableFeatures.join(',')}/; s/$/ ${UNLOCKED_SWITCHES.add.join(' ')}/`);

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
/** A live image's profile tool (LIVE_SH): closes the builder's tabs, audits and scrubs the profile. */
const LIVE_PROFILE_JS = guestFile('live-profile.cjs');
/** A live link limited to origins: the proxy's guard (guest/origin-guard.cjs), loaded from beside it. */
const ORIGIN_GUARD_JS = guestFile('origin-guard.cjs');
/** Not in the template: the create writes it into a restricted browser (CDP_FILTER_FILE). A
 *  global template's entrypoint is capped at 65536 characters (templateSpecSteps.ts
 *  TEMPLATE_ENTRYPOINT_MAX_GLOBAL); with this file in it (61344 as base64) it would be over. */
export const CDP_FILTER_JS = guestFile('cdp-filter.cjs');
/** CAPTCHA solving (browsers/captcha.ts): the agent and its config, written by the create of a
 *  browser with `captcha`, root's, beside the launch settings; not in the template. The config
 *  holds the per-browser token and is 0600 in a directory only root lists: the supervisor runs
 *  the agent as root (its loop below), so the browser user never reads the token. */
export const CAPTCHA_AGENT_FILE = `${LAUNCH_DIR}/captcha-agent.cjs`;
export const CAPTCHA_AGENT_JS = guestFile('captcha-agent.cjs');
export const CAPTCHA_CONFIG = `${LAUNCH_DIR}/captcha.json`;
/** What the agent logs once it runs (guest/captcha-agent.cjs startLine), in each of its modes:
 *  CAPTCHAs only, solving only when asked, or (mode "auto") every page on its egress. */
const AGENT_START_LINES = ['watching for CAPTCHAs', 'manual mode', 'watching pages'] as const;
const AGENT_READY_ERE = `\\[pt-captcha\\] (${AGENT_START_LINES.join('|')})`;
export const CAPTCHA_AGENT_READY = new RegExp(AGENT_READY_ERE);
/**
 * Puts the config and the agent the create wrote beside their places in place (root's; the config 0600,
 * moved in first and whole, so an agent already running never reads it half-written), then proves the
 * supervisor runs it from the log. Exit 3: not moved; 4: not running within `waitS` seconds.
 */
export function captchaAgentInstallCmd(waitS: number): string[] {
  const tmp = `${CAPTCHA_AGENT_FILE}.new`;
  const cfgTmp = `${CAPTCHA_CONFIG}.new`;
  return ['sh', '-c', `chown root:root ${tmp} ${cfgTmp} && chmod 644 ${tmp} && chmod 600 ${cfgTmp} && mv -f ${cfgTmp} ${CAPTCHA_CONFIG} && mv -f ${tmp} ${CAPTCHA_AGENT_FILE} || exit 3
i=0; until grep -aqE '${AGENT_READY_ERE}' ${APP_LOG}; do
  i=$((i + 1)); [ $i -gt ${waitS * 10} ] && exit 4; sleep 0.1
done`];
}
/** What the agent logs while it waits for a config (guest/captcha-agent.cjs IDLE_LINE): a warm pool's
 *  browser, whose agent the fill put in place before the browser had an owner. */
export const CAPTCHA_AGENT_IDLE = '[pt-captcha] idle: no config yet';
/** Beside the config, written by the agent (guest/captcha-agent.cjs stateFiles): its pid while it idles,
 *  and the nonce of the config it runs on. The fill and a claim check these, never the log's tail. */
export const CAPTCHA_AGENT_IDLE_FILE = `${LAUNCH_DIR}/captcha-agent.idle`;
export const CAPTCHA_AGENT_STARTED_FILE = `${LAUNCH_DIR}/captcha-agent.started`;
/** An agent idles now: its state file names a live process. */
const AGENT_IDLE_NOW = `[ -s ${CAPTCHA_AGENT_IDLE_FILE} ] && kill -0 "$(cat ${CAPTCHA_AGENT_IDLE_FILE})" 2>/dev/null`;
/**
 * A warm-pool fill's agent (browsers/captcha.ts preinstallCaptchaAgent): puts the agent the fill wrote
 * beside its file in place (root's, 0644) with no config, and proves the supervisor runs it idle.
 * Exit 3: not moved; 4: not idle within `waitS` seconds; 6: a config is already there (never a fill's).
 */
export function captchaAgentIdleCmd(waitS: number): string[] {
  const tmp = `${CAPTCHA_AGENT_FILE}.new`;
  return ['sh', '-c', `[ -e ${CAPTCHA_CONFIG} ] && exit 6
chown root:root ${tmp} && chmod 644 ${tmp} && mv -f ${tmp} ${CAPTCHA_AGENT_FILE} || exit 3
i=0; until ${AGENT_IDLE_NOW}; do
  i=$((i + 1)); [ $i -gt ${waitS * 20} ] && exit 4; sleep 0.05
done`];
}
/**
 * A claim's CAPTCHA solving on a warm pool's browser whose agent runs idle (captchaAgentIdleCmd): puts
 * the config the claim wrote beside its place (root's, 0600) in place, which the agent reads at once,
 * and waits for its start line naming `nonce`. Exit 5: no idle agent there (the caller installs it the
 * regular way); 3: not moved; 4: not started within `waitMs`.
 */
export function captchaAgentClaimCmd(nonce: string, waitMs: number): string[] {
  if (!/^[\w-]{1,64}$/.test(nonce)) throw new Error('captchaAgentClaimCmd: bad nonce');
  const tmp = `${CAPTCHA_CONFIG}.new`;
  return ['sh', '-c', `[ -f ${CAPTCHA_AGENT_FILE} ] && [ ! -e ${CAPTCHA_CONFIG} ] && ${AGENT_IDLE_NOW} || { rm -f ${tmp}; exit 5; }
chown root:root ${tmp} && chmod 600 ${tmp} && mv -f ${tmp} ${CAPTCHA_CONFIG} || exit 3
i=0; while :; do
  [ "$(cat ${CAPTCHA_AGENT_STARTED_FILE} 2>/dev/null)" = '${nonce}' ] && exit 0
  i=$((i + 1)); [ $i -gt ${Math.ceil(waitMs / 10)} ] && exit 4; sleep 0.01
done`];
}
/** A warm-pool claim's viewport: the nonce the claim writes for the CDP proxy (guest/cdp-proxy.cjs REFIT_FILE). */
export const REFIT_FILE = `${LAUNCH_DIR}/refit`;
/** Rewrites the browser's fingerprint with the window `w`x`h` (the launch file, or the create's env when
 *  none was written), after checking its own screen holds that window in its work area. */
const NODE_REFIT = [
  'const fs=require("fs"),[f,env,w,h]=process.argv.slice(1);',
  'let b="";try{b=fs.readFileSync(f,"utf8").trim()}catch{}',
  'if(!b){const l=fs.readFileSync(env,"utf8").split("\\n").filter((x)=>x.startsWith("PT_BROWSER_FP=")).pop();b=l?l.slice(14):""}',
  'if(!b)process.exit(5);',
  'const fp=JSON.parse(Buffer.from(b,"base64").toString("utf8")),W=+w,H=+h;',
  'if(!fp.screen||!fp.workArea||fp.screen.width<W||fp.screen.height-fp.workArea.top-fp.workArea.bottom<H)process.exit(6);',
  'fp.window={width:W,height:H};',
  'fs.writeFileSync(f+".new",Buffer.from(JSON.stringify(fp)).toString("base64")+"\\n",{mode:0o644});fs.renameSync(f+".new",f)',
].join('');
/**
 * A warm-pool claim's viewport on the running browser (browsers/service.ts claimFromPool), as root:
 * 1. the fingerprint in the launch file with the window the viewport needs (exit 5: no fingerprint;
 *    6: its screen does not hold that window), which the CDP proxy reads from now on;
 * 2. that window as Chromium's own --window-size in the launch flags, so a Chromium started again
 *    opens it (the flags file replaces the create's PT_BROWSER_LAUNCH_FLAGS: it carries them on);
 * 3. the nonce, then SIGUSR2 to the CDP proxy, which sizes the open windows and logs the nonce. Exit 0
 *    once it has; 7 when it could not; 8 when it said nothing in `waitMs`; 4 with no proxy; 3 when a
 *    file could not be written.
 */
export function claimViewportCmd(win: { width: number; height: number }, nonce: string, waitMs: number): string[] {
  if (!Number.isInteger(win.width) || !Number.isInteger(win.height) || !/^[\w-]{1,64}$/.test(nonce)) throw new Error('claimViewportCmd: bad window or nonce');
  const w = win.width, h = win.height;
  return ['sh', '-c', `set -f
L=${LAUNCH_DIR}
p=$(pgrep -u kernel -f '^node ${RUN_DIR}/cdp-proxy.js' | head -n 1); [ -n "$p" ] || exit 4
node -e '${NODE_REFIT}' $L/fp ${PT_ENV_FILE} ${w} ${h} || exit $?
if [ -f $L/flags ]; then o=$(cat $L/flags); else o=$(sed -n 's/^${LAUNCH_FLAGS_ENV}=//p' ${PT_ENV_FILE} | tail -n 1); fi
o=$(printf '%s\\n' $o | grep -v -e '^--window-size=' -e '^$' | tr '\\n' ' ')
printf '%s--window-size=${w},${h}\\n' "$o" >$L/flags.new && chmod 644 $L/flags.new && mv -f $L/flags.new $L/flags || exit 3
printf '%s\\n' ${nonce} >${REFIT_FILE}.new && chmod 644 ${REFIT_FILE}.new && mv -f ${REFIT_FILE}.new ${REFIT_FILE} || exit 3
kill -USR2 $p || exit 4
i=0; while :; do
  t=$(tail -c 65536 ${APP_LOG})
  case $t in *"refit ${nonce}: window"*) exit 0;; *"refit ${nonce} failed"*) exit 7;; esac
  i=$((i + 1)); [ $i -gt ${Math.ceil(waitMs / 10)} ] && exit 8; sleep 0.01
done`];
}

/** A person's window (browsers/fitWindow.ts): the requests the control plane writes for the CDP proxy, one
 *  file per request named by its nonce (guest/cdp-proxy.cjs FIT_DIR). */
export const FIT_DIR = `${LAUNCH_DIR}/fit`;
/** A string the CDP proxy carries once it can fit a window (guest/cdp-proxy.cjs FIT_MARK): a proxy of an
 *  older template has none, and is asked nothing. */
export const FIT_MARK = 'pt-window-fit/v1';
/**
 * One request to the CDP proxy for a person's window, as root (browsers/fitWindow.ts): the request (JSON,
 * a positional argument, never parsed by the shell) written under its nonce in FIT_DIR, then SIGUSR2 to
 * the proxy, which answers with a log line naming the nonce (`fit <nonce>: ...`, or `fit <nonce> refused:
 * <why>`), printed here. Exit 0 with the answer; 7 with the refusal; 8 when the proxy said nothing in
 * `waitMs`; 9 when the proxy predates fitting (FIT_MARK: nothing is written or signalled); 4 with no
 * proxy; 3 when the request could not be written. The request file goes either way.
 */
export function fitWindowCmd(nonce: string, request: string, waitMs: number): string[] {
  if (!/^[0-9a-f]{8,64}$/.test(nonce) || !Number.isInteger(waitMs) || waitMs < 0) throw new Error('fitWindowCmd: bad nonce or wait');
  return ['sh', '-c', `set -f
d=${FIT_DIR}
p=$(pgrep -u kernel -f '^node ${RUN_DIR}/cdp-proxy.js' | head -n 1); [ -n "$p" ] || exit 4
grep -qF '${FIT_MARK}' ${RUN_DIR}/cdp-proxy.js || exit 9
mkdir -p $d && chmod 755 $d || exit 3
printf '%s\\n' "$2" >$d/$1.new && chmod 644 $d/$1.new && mv -f $d/$1.new $d/$1 || exit 3
kill -USR2 $p || { rm -f $d/$1; exit 4; }
i=0; while :; do
  l=$(tail -c 65536 ${APP_LOG} | grep -F "fit $1" | tail -n 1)
  case $l in *"fit $1: "*) rm -f $d/$1; printf '%s\\n' "$l"; exit 0;; *"fit $1 refused: "*) rm -f $d/$1; printf '%s\\n' "$l"; exit 7;; esac
  i=$((i + 1)); [ $i -gt ${Math.ceil(waitMs / 10)} ] && { rm -f $d/$1; exit 8; }; sleep 0.01
done`, 'pt-fit-window', nonce, request];
}

/** One manual pass of the agent (POST /v1/browsers/:id/captcha/solve): its JSON line on stdout. */
export const captchaOnceCmd = (opts: string): string[] => ['node', CAPTCHA_AGENT_FILE, CAPTCHA_CONFIG, '--once', opts];
/** Not in the template either: the create of a browser with solve_captchas writes it here, root's,
 *  and the CDP proxy loads it from here (guest/captcha-solver.cjs). */
export const CAPTCHA_SOLVER_FILE = `${LAUNCH_DIR}/captcha-solver.cjs`;
export const CAPTCHA_SOLVER_JS = guestFile('captcha-solver.cjs');
/** While a person has the browser (a handoff, live.ts): the control plane writes the handoff's end
 *  (epoch ms) and its id here, root's, and removes it when the handoff ends, only if it still names
 *  that handoff (a late removal of an earlier one leaves a newer hold alone). The solver makes no
 *  try while it holds (guest/captcha-solver.cjs HOLD_FILE). Past that end it holds nothing, so a
 *  handoff that times out, or a guest the removal never reached, lets go by itself. */
export const CAPTCHA_HOLD_FILE = `${LAUNCH_DIR}/captcha-hold`;
export const captchaHoldCmd = (untilMs: number, handoffId: string, file = CAPTCHA_HOLD_FILE): string[] => ['sh', '-c',
  'printf "%s %s\\n" "$1" "$2" >"$3.new" && chown root:root "$3.new" && chmod 644 "$3.new" && mv -f "$3.new" "$3"', 'captcha-hold', String(Math.floor(untilMs)), handoffId, file];
/** The clear takes the file away by a rename (atomic: a write that lands after it is not touched),
 *  deletes it if it names this handoff, and otherwise puts it back with a hard link, which fails if
 *  a newer hold was written meanwhile (that one stays, and the older one goes). */
export const captchaHoldClearCmd = (handoffId: string, file = CAPTCHA_HOLD_FILE): string[] => ['sh', '-c',
  't="$2.clear.$$"; mv -f "$2" "$t" 2>/dev/null || exit 0; read -r u h <"$t"; [ "$h" = "$1" ] || ln "$t" "$2" 2>/dev/null; rm -f "$t"; exit 0',
  'captcha-hold-clear', handoffId, file];
/** What the CDP proxy logs once it has loaded the solver (guest/cdp-proxy.cjs captchaSolver). */
export const CAPTCHA_SOLVER_LOADED = 'the CAPTCHA solver is loaded';
/**
 * Puts the solver the create wrote beside its file (`${CAPTCHA_SOLVER_FILE}.new`) in place, root's,
 * then proves the CDP proxy runs it: the proxy looks for the file each second (guest/cdp-proxy.cjs),
 * and the guest log must say it loaded it, and that the proxy's own CDP session (the one the
 * solver clicks through) is attached. No signal: one that reached a proxy still starting would
 * end it. Exit 3: not moved; 4: not proven within `waitS` seconds. The launch directory exists by
 * then: the supervisor makes it before it starts the proxy, and the create runs this once the
 * proxy listens or Chromium answers.
 */
export function captchaSolverInstallCmd(waitS: number): string[] {
  const tmp = `${CAPTCHA_SOLVER_FILE}.new`;
  return ['sh', '-c', `chown root:root ${tmp} && chmod 644 ${tmp} && mv -f ${tmp} ${CAPTCHA_SOLVER_FILE} || exit 3
i=0; until grep -aq '${CAPTCHA_SOLVER_LOADED}' ${APP_LOG} && grep -aq 'injector attached' ${APP_LOG}; do
  i=$((i + 1)); [ $i -gt ${waitS * 10} ] && exit 4; sleep 0.1
done`];
}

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
/** CPU starvation, at which a check that gets no answer is not a miss (the proxy is slow, not hung):
 *  CPU "some" pressure (avg10, %) at or over WATCH_HOLD_CPU_SOME (the guest's own runnable threads
 *  waiting), or the host taking WATCH_HOLD_STEAL % or more of the guest's CPU time over the ask
 *  (steal, which the guest's pressure does not see). 23 browsers at once on one Dev host (2026-12-10,
 *  2 vCPU each, steal about 70% of the guests' time) left the proxy late for six asks in a row 4 to 7
 *  times in 207 benchmark loops, and each restart dropped its client's session. While starved the ask
 *  waits WATCH_ANSWER_STARVED_S. */
const WATCH_HOLD_CPU_SOME = 50;
const WATCH_HOLD_STEAL = 20;
const WATCH_ANSWER_STARVED_S = 15;
/** A proxy with no answer for this long is hung, starved or not: the misses a starved guest held. */
const WATCH_HANG_S = 180;
const LOG_CAP_BYTES = 16 * 1024 * 1024;
/** A simple command, never a shell function, so `$!` of a backgrounded Chromium is Chromium's own pid. */
const AS_BROWSER = `HOME=${HOME_DIR} setpriv --reuid=kernel --regid=kernel --init-groups --`;
/** The proxy, by its command line and the browser user only: no other process can be named. */
const KILL_PROXY = `pkill -9 -u kernel -f '^node ${RUN_DIR}/cdp-proxy.js'`;
/** Every Chromium process, by its name: before each Chromium start (the supervisor's `kc`, also its
 *  capture hold's), and in the control plane's restarts (RESTART_CHROMIUM_CMD, proxy.ts). Each name is
 *  read with the shell's own `read`, never `$(cat ...)`: that forked a `cat` per process, about 90 in a
 *  restored guest, and the restored browser's Chromium started 320 ms (p50, Dev 2026-12-03) after its
 *  CDP proxy for nothing but that scan. stderr goes before the input, so a process that exits mid-scan
 *  leaves no message and an empty name. Unquoted: a /proc entry is digits, and `case` does not split. */
export const KILL_CHROMIUM = 'for d in /proc/[0-9]*; do read -r pc 2>/dev/null <$d/comm || pc=; '
  + 'case $pc in chromium*|chrome*) kill -9 ${d#/proc/} 2>/dev/null;; esac; done';
/** The supervisor's shell function running KILL_CHROMIUM, defined once at its top. */
const KC = 'kc';


/**
 * The watch beside one Chromium (argv: its pid; or `logs`, the app log's cap), run as root by bash: a long-lived process the
 * memory guard never picks (it spares shells), which waits on a FIFO with `read -t` and reads the
 * pressure with builtins, so it starts no process between asks. While memory "full" pressure is at
 * WATCH_HOLD_MEM_FULL or over it starts none at all. The guard throttles the process that grew most
 * in a second; under a full stall the renderers are blocked and do not grow, while a probe just
 * started still pages itself in: the guard picked the probe ("slowed websocat"), saw it exit on its
 * timeout, and from then on wanted a pick growing 64 MiB/s, which a stalled tab never is, so no
 * tab was taken for minutes (release gate, 2026-11-23).
 *
 * An ask with no answer while the guest is starved for CPU (WATCH_HOLD_CPU_SOME, WATCH_HOLD_STEAL) is
 * no miss as long as the proxy's port still takes a connection: the proxy is late, not hung, and
 * restarting it drops every client's session (23 browsers at once on one Dev host, 2026-12-10: 4 to
 * 7 such restarts in 207 benchmark loops). Such an ask waits WATCH_ANSWER_STARVED_S, and the watch
 * says once per streak that it held. A proxy that takes no connection still misses, starved or not,
 * and WATCH_HANG_S with no answer at all (counted on /proc/uptime, outside memory pressure, which
 * starts it again) is a hang either way. Between asks it reads only with builtins (/proc/pressure/cpu,
 * /proc/stat, /proc/uptime): still no process; the 3 s connect check runs only after an ask with no answer.
 */
const WATCH_SH = `exec 3<>${RUN_DIR}/tick
pressure() { p=0; local k a; while read -r k a _; do [ "$k" = full ] && { p=\${a#avg10=}; p=\${p%.*}; }; done </proc/pressure/memory; } 2>/dev/null
# CPU starvation: cpu "some" pressure (q) and the share of CPU time the host took (st, from /proc/stat's
# steal) over the last window of a second of CPU time or more (an ask that fails at once keeps the share
# of the window before it); starved=1 at either threshold.
cpu() {
  q=0 starved=; local k a x u ni sy id io ir so sl t
  while read -r k a _; do [ "$k" = some ] && { q=\${a#avg10=}; q=\${q%.*}; }; done </proc/pressure/cpu
  read -r x u ni sy id io ir so sl _ </proc/stat; t=$((u + ni + sy + id + io + ir + so + sl))
  if [ -z "$pt" ]; then pt=$t ps=$sl
  elif [ "$t" -lt "$pt" ]; then pt=$t ps=$sl st=0
  elif [ $((t - pt)) -ge 100 ]; then st=$((100 * (sl - ps) / (t - pt))) pt=$t ps=$sl
  fi
  [ "\${q:-0}" -ge ${WATCH_HOLD_CPU_SOME} -o "$st" -ge ${WATCH_HOLD_STEAL} ] && starved=1
} 2>/dev/null
# Whether the proxy's port takes a connection within 3 s (bash's /dev/tcp; a full accept queue drops loopback SYNs,
# which would hold the connect for minutes). Only after an ask with no answer, outside memory pressure.
accepts() { timeout 3 bash -c 'exec 4<>/dev/tcp/127.0.0.1/${BROWSER_PORT}'; } 2>/dev/null
# Seconds since boot, which no clock step moves (the hang window).
now() { read -r ut _ </proc/uptime; ut=\${ut%.*}; }
if [ "$1" = logs ]; then
  # The app log, copied aside and truncated past LOG_CAP_BYTES; not looked at under pressure.
  while :; do
    read -r -t 10 -u 3 _
    pressure; [ "\${p:-0}" -ge ${WATCH_HOLD_MEM_FULL} ] && continue
    [ "$(wc -c <${APP_LOG})" -gt ${LOG_CAP_BYTES} ] && cp ${APP_LOG} ${APP_LOG}.1 && : >${APP_LOG}
  done
fi
c=$1 up= n=0 h=0 since= soft=1 start=$SECONDS st=0
cpu
while kill -0 "$c" 2>/dev/null; do
  t0=$SECONDS
  on=$up; [ $((SECONDS - start)) -ge ${WATCH_BOOT_S} ] && on=1
  pressure; cpu; a=${WATCH_ANSWER_S}; [ -n "$starved" ] && a=${WATCH_ANSWER_STARVED_S}
  if [ "\${p:-0}" -ge ${WATCH_HOLD_MEM_FULL} ]; then since=
  elif echo '{"id":1,"method":"Browser.getVersion"}' | timeout $a websocat -1 -t ws://127.0.0.1:${BROWSER_PORT}/ 2>/dev/null | grep -q '"product"'; then up=1 n=0 h=0 since= soft=1
  elif [ -n "$on" ]; then
    # A miss, unless the guest was starved for CPU over the ask and the proxy still takes connections:
    # then it is held (slow, not hung), and only WATCH_HANG_S with no answer restarts it.
    [ -n "$since" ] || { now; since=$ut; }
    cpu
    if [ -n "$starved" ] && accepts; then
      [ "$h" -eq 0 ] && echo "[pt-browser] CDP on port ${BROWSER_PORT} is late under CPU starvation (cpu some \${q:-0}%, steal $st%); not counted as a miss"
      h=$((h + 1))
    else n=$((n + 1))
    fi
  fi
  [ -n "$since" ] && now
  if [ "$n" -ge ${WATCH_MISSES} ] || { [ -n "$since" ] && [ $((ut - since)) -ge ${WATCH_HANG_S} ]; }; then
    if [ -n "$soft" ] && curl -sf -m ${WATCH_ANSWER_S} http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1; then
      echo "[pt-browser] CDP on port ${BROWSER_PORT} has not answered for $((n + h)) checks in a row ($h while starved) and Chromium does; restarting the CDP proxy"
      ${KILL_PROXY}; soft= n=0 h=0 since=
    else
      echo "[pt-browser] CDP on port ${BROWSER_PORT} has not answered for $((n + h)) checks in a row ($h while starved); restarting the browser"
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
  // A certificate warning page has no way past it: no Proceed link, and neither its typed bypass
  // keyword nor its page script's proceed() loads the site. A client drives the page, so without
  // this it could click past a man in the middle, who then reads the browser's HTTPS traffic and
  // the cookies in it (Chrome for Testing 159, a self-signed site: 6 of 6 tries got past, 0 of 6 with it).
  SSLErrorOverrideAllowed: false,
  // No saved password, address or card is filled into a page, where a client reads it: Chromium fills a
  // full profile's saved password into its site's sign-in form once the page has a user gesture, which a
  // client's click is (measured, Chrome for Testing 159 and on Dev 155: filled and read after a CDP
  // click). PasswordManagerEnabled false (the image's own policy sets it too) stops only new saves;
  // PasswordManagerBlocklist '*' stops the fill, the dropdown's included (measured on Dev, 155). The
  // profile keeps its saved passwords; they are never filled here.
  PasswordManagerEnabled: false,
  PasswordManagerBlocklist: ['*'],
  AutofillAddressEnabled: false,
  AutofillCreditCardEnabled: false,
  // No site reads or writes the guest's files through the File System Access API, a grant a profile
  // stored included (the load also drops stored grants: profileArchiveGuest.ts SCRUB_PROFILE_JS).
  DefaultFileSystemReadGuardSetting: 2,
  DefaultFileSystemWriteGuardSetting: 2,
});
/**
 * Restricted CDP's network layer: what Chromium may open on the guest itself. The policy and the
 * CDP filter judge names and URLs, and a name decides nothing: a public name that resolves to
 * 127.0.0.1 (DNS rebinding), or a public page that redirects to http://127.0.0.1:L/, put a guest
 * service in a page a client reads with Runtime.evaluate (the filter only learns of a move from
 * frameNavigated, after a pipelined batch is forwarded: 4800 of 4800 reads landed). So the
 * connections are refused where they are made. Chromium, its renderers and the CDP proxy run as
 * the browser user; for that user's OUTPUT, one new TCP connection (SYN) or UDP packet to an
 * address of the guest itself (127.0.0.0/8, ::1 and the guest's own address: iptables addrtype
 * LOCAL) or to link-local (169.254.0.0/16, fe80::/10) is rejected, except to the three loopback
 * ports Chromium legitimately uses: its own DevTools port (the CDP proxy is the same user and
 * dials it), the proxy forwarder's, and the TLS server of the filter's own policy proof
 * (RESTRICTED_PROOF_PORT). The DevTools port stays reachable to page script too: the policy's
 * URLBlocklist stops only navigations and frames to it, so a page's fetch, img or WebSocket gets
 * there (a no-cors fetch of /json/version from about:blank: 200, measured on Dev). What keeps page
 * script from using it is DevTools' own checks and Chromium's: a WebSocket to a DevTools endpoint
 * is refused for a page's Origin (DevTools' Origin check), a CORS read of /json/version and the
 * preflight of PUT /json/new fail (CORS), and Local Network Access keeps a public page off loopback.
 * Replies of a server the browser user owns (the CDP proxy answering the watch on loopback) are not
 * new connections and pass. Public and private addresses elsewhere are the host's egress policy's.
 *
 * One iptables-restore --noflush per family, so each family's rules change in one commit: the
 * chain is declared (made, or emptied when it is there) and refilled, and the OUTPUT jump added
 * when it is missing, all in one table replace (legacy) or one transaction (nft). A reinstall on a
 * guest that has the rules never leaves the chain empty under a live jump (flushed and refilled
 * one command at a time, a page's connection got through in 19 of 20 reinstalls on Dev).
 * Idempotent. Exits non-zero when the rules did not go in, which ends the supervisor (after
 * RESTRICTED_NET_TRIES), or fails the create or the upgrade.
 *
 * One install at a time (RESTRICTED_NET_LOCK, flock, held by this shell only): the supervisor's and
 * the create's own (restrictedNetCmd) start in the same millisecond on a restored guest, and both
 * found no jump and added one (Dev 2026-12-06: two identical jumps in OUTPUT, packets through the
 * chain twice). Where /run is not this user's to write (a test's user namespace), the lock is in /tmp.
 */
export const RESTRICTED_NET_CHAIN = 'PT_RESTRICTED';
export const RESTRICTED_NET_USER = 'kernel';
/** The loopback port of the policy proof's TLS server (guest/cdp-filter.cjs PROOF_PORT). */
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const RESTRICTED_PROOF_PORT: number = (require('./guest/cdp-filter.cjs') as { PROOF_PORT: number }).PROOF_PORT;
const LOOPBACK_PORT_EXEMPT = [CHROMIUM_CDP_PORT, PROXY_FORWARDER_PORT, RESTRICTED_PROOF_PORT];
export const RESTRICTED_NET_LOCK = '/run/pt-restricted-net.lock';
/** How long an install waits for one already running (each takes about half a second). */
const RESTRICTED_NET_LOCK_WAIT_S = 10;
export function restrictedNetScript(user: string = RESTRICTED_NET_USER, exempt: readonly number[] = LOOPBACK_PORT_EXEMPT): string {
  const c = RESTRICTED_NET_CHAIN;
  const lock = `l=${RESTRICTED_NET_LOCK}; [ -w /run ] || l=/tmp/pt-restricted-net.lock
exec 8>>"$l" && flock -w ${RESTRICTED_NET_LOCK_WAIT_S} 8 || exit 1`;
  const jump = `-m owner --uid-owner ${user} -j ${c}`;
  const rules = (t: string, loop: string, linkLocal: string, ports: readonly number[]) => {
    const commit = ['*filter', `:${c} -`,
      ...ports.map((p) => `-A ${c} -p tcp --syn -d ${loop} --dport ${p} -j RETURN`),
      `-A ${c} -p tcp --syn -m addrtype --dst-type LOCAL -j REJECT --reject-with tcp-reset`,
      `-A ${c} -p udp -m addrtype --dst-type LOCAL -j REJECT`,
      `-A ${c} -p tcp --syn -d ${linkLocal} -j REJECT --reject-with tcp-reset`,
      `-A ${c} -p udp -d ${linkLocal} -j REJECT`];
    return `j=; ${t} -w -C OUTPUT ${jump} 2>/dev/null || j='-I OUTPUT 1 ${jump}'
printf '%s\\n' ${commit.map((l) => `'${l}'`).join(' ')} \${j:+"$j"} COMMIT | ${t}-restore -w --noflush || exit 1`;
  };
  return `${lock}\n${rules('iptables', '127.0.0.0/8', '169.254.0.0/16', exempt)}\n${rules('ip6tables', '::1/128', 'fe80::/10', [])}\n`;
}
/** Succeeds when the rules are in this guest (a reboot from an older template empties them). */
export const RESTRICTED_NET_CHECK = `iptables -w -C OUTPUT -m owner --uid-owner ${RESTRICTED_NET_USER} -j ${RESTRICTED_NET_CHAIN} 2>/dev/null && ip6tables -w -C OUTPUT -m owner --uid-owner ${RESTRICTED_NET_USER} -j ${RESTRICTED_NET_CHAIN} 2>/dev/null`;
/** The create's own install, as root, for a guest restored without the create's env (as the policy's). */
export const restrictedNetCmd = (): string[] => ['sh', '-c', restrictedNetScript(), 'restricted-net'];
const RESTRICTED_NET_FILE = 'restricted-net.sh';
/** How many times, half a second apart, the supervisor tries the rules before it gives up. At a cold
 *  boot their kernel modules (owner, addrtype) load from the pt-kmod disk, which pt-init waits at
 *  most 3 s for; a slower one would otherwise end the supervisor for good. 15 s, then it ends,
 *  saying so: no Chromium starts without the rules. */
export const RESTRICTED_NET_TRIES = 30;

const WRITE_RESTRICTED_POLICY = `[ -z "$${CDP_ACCESS_ENV}" ] || { mkdir -p ${RESTRICTED_POLICY_FILE.replace(/\/[^/]+$/, '')} && echo '${JSON.stringify(restrictedPolicy(CHROMIUM_CDP_PORT))}' >${RESTRICTED_POLICY_FILE}; } || exit 1
[ -z "$${CDP_ACCESS_ENV}" ] || { t=0; until sh $R/${RESTRICTED_NET_FILE}; do t=$((t + 1)); [ $t -lt ${RESTRICTED_NET_TRIES} ] || { echo "[pt-browser] the restricted network rules did not go in after $t tries; Chromium is not started"; exit 1; }; sleep 0.5; done; }
`;

/**
 * A Chromium restart the create asks for (proxy.ts applyLaunch, RESTART_CHROMIUM_CMD) writes this
 * before it kills Chromium, and the supervisor starts the next one at once instead of after its
 * one-second pause. The pause is there for a Chromium that exits by itself, so one that cannot
 * start does not spin; a restart the create asked for paid it on every managed-proxy create
 * (Dev, 2026-12-03: 1.33 s from the launch files written to the new Chromium, 1.0 s of it the
 * pause). Read once and removed. Root's run directory: the browser user cannot write it.
 */
export const RESTART_NOW_FILE = `${RUN_DIR}/restart`;
/** A headful browser's managed policy, in its image (HEADFUL_STEPS): its display is a live view's
 *  (guest/screen.cjs), and the display carries real keyboard and mouse input, which reaches
 *  Chromium's own UI and not only the page. On Dev, with no such policy, F12 opened DevTools, a
 *  typed chrome://settings/passwords and file:///var/lib/platinum-browser/ loaded, a typed
 *  javascript: URL ran in the page, and Ctrl+O opened a native file dialog. With this one, none
 *  did (2026-12-04), and CDP clients still attach, navigate, evaluate and read cookies.
 *
 *  It blocks what the restricted policy blocks and more (view-source:, typed javascript: URLs,
 *  the password manager, extensions, incognito, guest and added profiles, the print dialog)
 *  and allows the same (the omnibox's own popups; a new tab still opens: the image's new tab page
 *  is a web page, NewTabPageLocation), so the restricted policy's guarantees hold in a restricted
 *  headful browser whichever file Chromium reads last: it reads every file in the directory and,
 *  for a policy set in more than one, the last name in byte order wins (measured, Chrome for
 *  Testing 159); this one is named to come after RESTRICTED_POLICY_FILE. It applies to every
 *  headful browser, so a CDP client of a headful browser cannot open file://, chrome:// or
 *  view-source: pages either (docs/browsers.md). */
export const SCREEN_POLICY_FILE = '/etc/chromium/policies/managed/pt-screen.json';
export const screenPolicy = (devtoolsPort: number) => {
  const r = restrictedPolicy(devtoolsPort);
  return {
    URLBlocklist: [...r.URLBlocklist, 'view-source:*', 'javascript://*'], URLAllowlist: r.URLAllowlist, AllowFileSelectionDialogs: false,
    // The browser's UI holds no secret a viewer could open: no saved passwords (a "Save password?"
    // bubble showed the agent's password to a click, review of #4018), no extensions (the image ships none
    // and loads none; basePolicy blocks every install too), no incognito, guest or added profile.
    PasswordManagerEnabled: false,
    ExtensionInstallBlocklist: ['*'], ExtensionSettings: { '*': { installation_mode: 'blocked' } },
    IncognitoModeAvailability: 1, BrowserGuestModeEnabled: false, BrowserAddPersonEnabled: false,
    // No print dialog: with chrome:// blocked, window.print() opened a blocked preview and froze its
    // page for good. Off, it returns at once and Page.printToPDF still works (Dev, 2026-12-04).
    PrintingEnabled: false,
  };
};
/**
 * Every browser's managed policy, written by every supervisor at boot, before Chromium starts: no
 * extension is installed but the ones a create attaches. BlockExternalExtensions stops what external
 * providers would install (a user-data-dir's `External Extensions/<id>.json` with a .crx installed and
 * ran an extension at Chromium's start, measured on Chrome for Testing 159), and the blocklist stops
 * any other install (the Web Store, an extension a profile registers). A browser with attached
 * extensions gets extensionsGuest.ts EXTENSION_POLICY_FILE, which sorts after this file and allows
 * them (Chromium takes a policy set in two files from the one whose name sorts last); it leaves
 * BlockExternalExtensions as this file sets it. The profile-side check is the load's own
 * (profileArchiveGuest.ts SCRUB_PROFILE_JS): this is the layer under it.
 */
export const BASE_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-base.json';
export const basePolicy = () => ({
  BlockExternalExtensions: true,
  ExtensionInstallBlocklist: ['*'],
  ExtensionSettings: { '*': { installation_mode: 'blocked' } },
  // No native messaging host a user-level directory names (only the system's, which the image ships none of),
  // and no browser sign-in (no account's sync or tokens in a browser an API key drives).
  NativeMessagingUserLevelHosts: false,
  BrowserSignin: 0,
});
const WRITE_BASE_POLICY = `mkdir -p ${BASE_POLICY_FILE.replace(/\/[^/]+$/, '')} && echo '${JSON.stringify(basePolicy())}' >${BASE_POLICY_FILE}`;
/** Chromium's own download folder, for every context, whatever a client asked: the downloads
 *  directory (guest/cdp-proxy.cjs DL, browsers/files.ts DOWNLOAD_DIR). A CDP client's download behavior
 *  wins while that client is connected; when it disconnects, Chromium puts the context back to its own
 *  behavior, which would otherwise save to $HOME/Downloads, a folder the API neither lists nor deletes
 *  from. A managed policy, written by every supervisor at boot, before Chromium starts. */
export const DOWNLOADS_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-downloads.json';
export const downloadsPolicy = () => ({ DownloadDirectory: '/var/lib/platinum-browser/downloads', PromptForDownloadLocation: false });
const WRITE_DOWNLOADS_POLICY = `mkdir -p ${DOWNLOADS_POLICY_FILE.replace(/\/[^/]+$/, '')} && echo '${JSON.stringify(downloadsPolicy())}' >${DOWNLOADS_POLICY_FILE}`;
/**
 * A managed-proxy browser resolves names over HTTPS, in Chromium's secure mode (no fallback to
 * the system resolver), so its lookups leave through the residential exit with its pages. With
 * the system resolver Chromium asked 1.1.1.1 and 8.8.8.8 from the host's address, and DNS-leak
 * pages (bash.ws, browserleaks, ip-api's edns) showed Paris resolvers beside a US exit (Dev,
 * 2026-12-03). Measured on a Dev browser with this policy and the guest's resolver set to Google
 * alone: bash.ws saw Cloudflare's resolvers only, against 28 Google lookups without it; Chromium
 * still asks the system resolver once, for the DoH server's own name (with no system resolver
 * at all no name resolved). Two resolvers of two operators, each the template Chrome's own
 * settings offer for it: in secure mode there is no fallback to the system resolver, so an exit
 * that cannot reach one of them would otherwise hand out a browser that resolves no name (the
 * create also proves one of them answers through the exit, proxy.ts DOH_PROBE_URLS).
 *
 * Chromium reads managed policy only when it starts (RESTART_CHROMIUM_CMD), so it is written
 * twice, like the restricted policy: by the supervisor before the first start, when the create's
 * env names it (DOH_ENV; a guest file, so the entrypoint stays under its cap), and by the create
 * before the Chromium restart that puts the proxy's switches in (proxy.ts applyProxy), for a
 * guest restored before the host wrote that env.
 */
export const DOH_ENV = 'PT_BROWSER_DOH';
export const DOH_TEMPLATES = ['https://chrome.cloudflare-dns.com/dns-query', 'https://dns.google/dns-query{?dns}'] as const;
export const DOH_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-doh.json';
/** DnsOverHttpsTemplates takes several templates separated by spaces. */
export const DOH_POLICY = { DnsOverHttpsMode: 'secure', DnsOverHttpsTemplates: DOH_TEMPLATES.join(' ') } as const;
const dohPolicySh = () => {
  const dir = DOH_POLICY_FILE.replace(/\/[^/]+$/, '');
  return `mkdir -p ${dir} && printf %s '${JSON.stringify(DOH_POLICY)}' >${DOH_POLICY_FILE}.new && mv -f ${DOH_POLICY_FILE}.new ${DOH_POLICY_FILE}`;
};
const WRITE_DOH_POLICY = `[ -z "$${DOH_ENV}" ] || sh $R/doh.sh || exit 1
`;

/** The X display the headful browser draws on, its socket directory, and what waits for it. */
const X_DISPLAY = ':1';
const X_SOCKETS = '/tmp/.X11-unix';
/** Root's mark, in the run directory, that the window manager owns the display (HEADFUL_DISPLAY
 *  writes it once xprop sees openbox's _NET_SUPPORTING_WM_CHECK, and removes it when openbox exits). */
export const WM_READY = `${RUN_DIR}/wm-ready`;
/** Bounded (10 s): a Chromium started without a display exits, and the loop starts it again. */
const WAIT_FOR_DISPLAY = `  n=0; until [ -S ${X_SOCKETS}/X1 ] && DISPLAY=${X_DISPLAY} xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done`;
/** The same for a browser created with HUMAN_ENV: shell tests only, no process. The display and the
 *  window manager are in the template's image, so a restored browser's first Chromium start finds
 *  both at once; the xprop and grep of WAIT_FOR_DISPLAY were the restored headful guest's only forks
 *  between its kill scan and Chromium. */
const WAIT_FOR_MARK = `  n=0; until [ -S ${X_SOCKETS}/X1 ] && [ -f ${WM_READY} ] || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done`;

/** The display server's RFB socket (Xtigervnc -rfbunixpath), in a directory of the browser user's
 *  own inside the run directory: the CDP proxy, which runs as that user, bridges it
 *  (guest/screen.cjs); nothing listens for RFB on any TCP port. */
const SCREEN_DIR = `${RUN_DIR}/screen`;
export const SCREEN_SOCKET = `${SCREEN_DIR}/rfb`;
/** The display stream's guest side: in the image (HEADFUL_STEPS), root's, loaded into the CDP
 *  proxy's process ahead of the proxy (NODE_OPTIONS in the headful supervisor). */
export const SCREEN_BRIDGE = '/opt/pt-browser/screen.cjs';
/** Run before each headful Chromium start, as the browser user: the profile's zoom levels go
 *  (guest/unzoom.cjs), so a zoom never outlives its Chromium into the fingerprint. */
export const ZOOM_RESET = '/opt/pt-browser/unzoom.cjs';
const UNZOOM = `  ${AS_BROWSER} node ${ZOOM_RESET} ${PROFILE_DIR}/Default/Preferences`;
/** The same for a browser created with HUMAN_ENV: only for a profile that names a zoom level (both keys
 *  unzoom.cjs removes end in it), read by the browser user. A create's first start has an empty profile
 *  (no Preferences at all), and node started for nothing before it. */
const UNZOOM_IF_ZOOMED = `  z=${PROFILE_DIR}/Default/Preferences; [ -f $z ] && ${AS_BROWSER} grep -qs zoom_level $z && ${AS_BROWSER} node ${ZOOM_RESET} $z`;
/** A create of an org with browsers that read like a person's (config.ts browserHumanLikeEnabled) passes
 *  this as 1: the headful Chromium start waits on the window manager's mark and runs the zoom reset only
 *  for a zoomed profile, and the CDP proxy focuses the start page and gives a client's mouse press a
 *  mouse's pressure (guest/cdp-proxy.cjs parts 2 and 6). A PT_BROWSER_ name, so the capture hold exports
 *  it. Without it the guest runs as it did before it. */
export const HUMAN_ENV = 'PT_BROWSER_HUMAN';
/** The headful Chromium start's display wait and zoom reset, by HUMAN_ENV. */
const BEFORE_HEADFUL_START = `  if [ -n "$${HUMAN_ENV}" ]; then\n${UNZOOM_IF_ZOOMED}\n${WAIT_FOR_MARK}\n  else\n${UNZOOM}\n${WAIT_FOR_DISPLAY}\n  fi`;

/**
 * The headful browser's display: TigerVNC's Xvnc, an X server that is also the display stream's
 * source (live links, guest/screen.cjs), and openbox, the window manager, so Chromium's window is
 * maximized and focused as on a desktop (with none, a page reads document.hasFocus() false). The
 * screen is Xvfb's (1920x1080, depth 24, 96 dpi): on Dev, screen, colour depth, devicePixelRatio,
 * window and viewport sizes, WebGL strings and fonts read the same on both (2026-12-04). Xvnc
 * listens for RFB on a Unix socket only (SCREEN_SOCKET, 0600, the browser user's) and on no TCP
 * port, asks no password (the socket is the boundary; only the control plane's filtered relay
 * reaches the bridge), and never sends or takes the clipboard, never resizes the screen for a
 * viewer, takes no key or pointer event from any viewer (a stream is pixels only: a person's input
 * goes over a live link's CDP socket, where its scope applies; a token sent straight to a host's
 * edge reaches the bridge without the control plane, and its input must not reach Chromium's own
 * UI either), and treats every viewer as shared, so one never disconnects another. It never blacklists
 * its one peer: every viewer comes through the guest bridge, so Xvnc's default (a peer whose
 * connections close before the handshake, five times, is refused for a doubling while) shut out
 * every viewer after a few closed drawers (review of #4018: 12 aborted viewers, then none could
 * connect; with -BlacklistTimeout 0 the next one does). Both as the browser user, each restarted
 * on its own when it exits; a lost display takes Chromium with it, and Chromium's loop waits for
 * the display before starting it again. The socket directories are made afresh by root (a symlink
 * left there is removed, not followed). openbox reads the template's config (guest/openbox-rc.xml,
 * HEADFUL_STEPS) with margins added, root's in the run directory: they keep the work area's top bar
 * (HEADFUL_WORK_AREA) out of a maximized window and out of _NET_WORKAREA, which Chromium reads for
 * screen.avail*. An image with no config to add them to (sed says so in the log) gets a minimal
 * one: the window still leaves the bar the fingerprint says is there. Once openbox owns the display
 * the window manager's loop marks it (WM_READY), and unmarks it when openbox exits, so a Chromium
 * start of a browser created with HUMAN_ENV waits on two file tests (WAIT_FOR_MARK). The mark is
 * kept whatever the create: the display starts in the template's builder, before any create's env.
 */
const OPENBOX_RC = '/etc/xdg/openbox/rc.xml';
const HEADFUL_DISPLAY = `X=${X_SOCKETS} S=${SCREEN_DIR}
rm -rf $X /tmp/.X1-lock $S; mkdir -m 1777 $X && mkdir -m 700 $S && chown -h kernel:kernel $S || exit 1
m='<margins><top>${HEADFUL_WORK_AREA.top}</top></margins>' o=$R/openbox.xml
sed "s#</openbox_config>#$m&#" ${OPENBOX_RC} >$o; grep -q margins $o || echo "<openbox_config>$m</openbox_config>" >$o
(while :; do
  ${AS_BROWSER} Xtigervnc ${X_DISPLAY} -geometry ${HEADFUL_SCREEN.width}x${HEADFUL_SCREEN.height} -depth ${HEADFUL_SCREEN.depth} -dpi ${HEADFUL_SCREEN.dpi} -ac -nolisten tcp -rfbport -1 -rfbunixpath ${SCREEN_SOCKET} -rfbunixmode 0600 -SecurityTypes None -SendCutText 0 -AcceptCutText 0 -SendPrimary 0 -SetPrimary 0 -AcceptSetDesktopSize 0 -AcceptKeyEvents 0 -AcceptPointerEvents 0 -AlwaysShared -BlacklistTimeout 0 -desktop browser
  echo "[pt-browser] the display server exited ($?); starting it again"
  rm -f $X/X1 /tmp/.X1-lock ${SCREEN_SOCKET}
  sleep 0.5
done) &
(while :; do
  until [ -S $X/X1 ]; do sleep 0.1; done
  DISPLAY=${X_DISPLAY} ${AS_BROWSER} openbox --sm-disable --config-file $o &
  b=$! n=0
  until DISPLAY=${X_DISPLAY} xprop -root _NET_SUPPORTING_WM_CHECK 2>/dev/null | grep -q 'window id' || ! kill -0 $b 2>/dev/null || [ $n -ge 100 ]; do sleep 0.1; n=$((n + 1)); done
  kill -0 $b 2>/dev/null && : >${WM_READY}
  wait $b; s=$?
  rm -f ${WM_READY}
  echo "[pt-browser] the window manager exited ($s); starting it again"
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
/** The page script minified, the wave-3 one still strict. Bun's transpiler drops every
 *  "use strict" (it writes modules, which are strict anyway), but the page gets the function's own
 *  text, called on its own: a sloppy function. Sloppy, ptStealth3's toString would box a primitive
 *  receiver and its once-per-realm check would never match, so a service worker reached twice got
 *  two copies (creepjs: 7 lies there, Dev 2026-12-04). ptStealth (wave 3 off) stays as it shipped. */
export function strictStealth(minified: string): string {
  const out = minified.replace(/function ptStealth3\(([^)]*)\)\{/, (m) => `${m}"use strict";`);
  if (out === minified) throw new Error('stealth.cjs: no ptStealth3( in the minified file to make strict');
  return out;
}

/** Every guest file the supervisor writes into the run directory, in one packed JSON object
 *  that the image's node unpacks: one stream compresses across the files. */
const guestBundle = (flags: readonly string[], camoFlags: readonly string[], extra: Record<string, string> = {}) => brotliCompressSync(JSON.stringify({
  'chromium.flags': flags.join(' '),
  'chromium-camo3.flags': camoFlags.join(' '),
  'cdp-proxy.js': shrinker.transformSync(CDP_PROXY_JS),
  'stealth.cjs': strictStealth(minifier.transformSync(STEALTH_JS)),
  'origin-guard.cjs': shrinker.transformSync(ORIGIN_GUARD_JS),
  'fwd.js': shrinker.transformSync(PROXY_FORWARDER_JS),
  'watch.sh': WATCH_SH,
  'env-wait.sh': ENV_COMPLETE_WAIT,
  // The image's managed policy, edited before any Chromium starts (UNBLOCK_PERMISSIONS); a file, so
  // the entrypoint stays under its cap.
  'policy.sh': UNBLOCK_PERMISSIONS,
  [RESTRICTED_NET_FILE]: restrictedNetScript(),
  'wba-signer.js': shrinker.transformSync(WBA_SIGNER_SCRIPT),
  // A Windows fingerprint's fonts (fontPersona.ts), one fontconfig file per set: Chromium starts
  // with the one its create env names (FONTS_ENV).
  ...Object.fromEntries(FONT_SETS.map((set) => [`fontconfig-${set}.conf`, windowsFontConfig(set === 'windows-11')])),
  // A managed-proxy browser's DNS-over-HTTPS policy (DOH_POLICY), run when the env names it.
  'doh.sh': dohPolicySh(),
  // Each feature's list step (listStep), sourced by the supervisor after it picks a list.
  ...LIST_STEPS,
  ...extra,
}), { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT } }).toString('base64');
/** The files a supervisor writes into the run directory, by name, as the guest unpacks them. */
export function guestFiles(supervisor: string): Record<string, string> {
  const m = /^echo ([A-Za-z0-9+/=]+) \| base64 -d \| node -e /m.exec(supervisor);
  if (!m) throw new Error('no guest files in the supervisor');
  return JSON.parse(brotliDecompressSync(Buffer.from(m[1], 'base64')).toString('utf8'));
}
/** The script a supervisor runs, the files it sources or runs from the bundle (`. $R/x.sh`,
 *  `sh $R/x.sh`) put back where it does: what a reader (or a test) checks the order and content of. */
export function expandedSupervisor(supervisorText: string): string {
  const f = guestFiles(supervisorText);
  return supervisorText.replace(/^(?:\.|sh) \$R\/([\w-]+\.sh)(\n|$)/gm, (m, name: string) => (f[name] ? `${f[name].replace(/\n?$/, '\n')}` : m));
}
// The minifier gives a module that names __dirname or __filename an empty one of its own.
for (const src of [CDP_PROXY_JS, STEALTH_JS, ORIGIN_GUARD_JS, PROXY_FORWARDER_JS, WBA_SIGNER_SCRIPT, LIVE_PROFILE_JS]) {
  if (/__dirname|__filename/.test(src)) throw new Error('a guest program names __dirname or __filename, which the minifier empties');
}
// Chromium's switches go in as a file read back unquoted: none holds a space or a glob character.
for (const f of [...CHROMIUM_FLAGS, ...HEADFUL_FLAGS, ...CHROMIUM_FLAGS_CAMO3, ...HEADFUL_FLAGS_CAMO3]) if (/[\s*?[\]'"$`\\]/.test(f)) throw new Error(`switch not safe unquoted: ${f}`);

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
/** After the warm-up, the builder reads the rest of Chromium's install, so a restored browser's
 *  first start and first page load read none of it from its own disk: the host keeps a browser
 *  template's page cache in its image (seedBaker.ts keepsPageCache, host-agent
 *  prepTemplateGuest). Both pinned images unpack Chrome for Testing into /opt/chrome-for-testing
 *  and link /usr/bin/chromium to its binary (their build history). The top-level files only: the
 *  binary (299 MB), its paks, ICU data and GPU libraries, 346 MB in all for 155.0.8059.84; not
 *  locales/ (50 MB, one pak per language) or WidevineCdm/. It runs once the warm-up's Chromium
 *  is dead and its memory is free again. */
// node too (118 MB): the guest's CDP proxy is node, and a create waits for it to listen; cold, that
// took 718 ms p50 of a 1.2 s create (Dev 2026-12-03, waterfall in #3965).
const READ_CHROMIUM = 'cat /opt/chrome-for-testing/* /usr/local/bin/node >/dev/null 2>&1';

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
/**
 * Prestart (flags.browser_proxy_prestart, seedBaker.ts builderEnv). A builder captured with
 * PROXY_PRESTART_ENV starts the CDP proxy before its hold (PROXY_PRESTART): node boots and compiles
 * the proxy, which then blocks at its first statement on PRESTART_GO, before any env read or random
 * draw (guest/cdp-proxy.cjs), and the hold marks the builder ready only once it is parked. A create
 * restored from that image has its hold write the create's whole PT_BROWSER_ lines to
 * PRESTART_ENV_FILE and open PRESTART_GO: the proxy listens within milliseconds instead of starting
 * node beside Chromium on the guest's vCPUs, which a create waited ~350 ms for (us-east EPYC
 * 2026-12-11, 207 no-pool creates: restore end to its proxy listening). A restart of the proxy
 * exports PRESTART_ENV_FILE first, and one before the release waits for it, so no proxy of a
 * restored browser ever runs on the builder's env. Not for a live image, which runs its own.
 *
 * Random state. Node seeds V8's Math.random and OpenSSL's generator at its start, so a prestarted
 * proxy's are the image's, the same in every browser restored from it, and a restore is no fork:
 * neither reseeds. So the proxy replaces every JS random source at its release with reads of the
 * kernel's pool, which the host reseeds at every restore (guest/cdp-proxy.cjs kernelRandom), and its
 * proof certificate's key comes from there too (guest/cdp-filter.cjs selfSignedCert); the giga check
 * browsers.proxy_prestart compares two restores of one image. What stays the image's, in every
 * browser restored from one host's image until it is captured again: OpenSSL's draws inside a TLS
 * handshake (only the policy proof's server on 127.0.0.1, serving a fixed page to the guest's own
 * Chromium), V8's hash seed, and node's address-space layout. The proxy is reachable only through its
 * own browser's authenticated CDP endpoint, so another browser's layout helps only someone who
 * already holds that browser's credentials; a live image accepts the same layout residual for every
 * process (LIVE below).
 */
export const PROXY_PRESTART_ENV = 'PT_BROWSER_PROXY_PRESTART';
// Root's directory (the FIFO and the create's env, which root writes) and the browser user's (only the
// proxy's parked mark): root never writes in a directory the browser user could redirect.
const PRESTART_DIR = `${RUN_DIR}/prestart`;
const PRESTART_GO = `${PRESTART_DIR}/go`;
const PRESTART_ENV_FILE = `${PRESTART_DIR}/release.env`;
const PRESTART_PARKED = `${RUN_DIR}/prestart-k/parked`;
const prestartOn = () => `[ -n "$${PROXY_PRESTART_ENV}" ] && [ -n "$${CAPTURE_ENV}" ] && [ -z "$${LIVE_CLASS_ENV}" ]`;
/** The proxy's restart loop when prestarted: the first start parks (guest/cdp-proxy.cjs); every
 *  later one exports the create's env first, waiting for it while the browser is not released. */
function proxyPrestartLoop(nodeOpts: string): string {
  return `if ${prestartOn()}; then
  mkdir -p -m 755 ${PRESTART_DIR} ${RUN_DIR}/prestart-k && chown -h kernel:kernel ${RUN_DIR}/prestart-k && chmod 700 ${RUN_DIR}/prestart-k \
    && mkfifo -m 600 ${PRESTART_GO} && chown -h kernel:kernel ${PRESTART_GO} && pt_prestart=1
fi
if [ -n "$pt_prestart" ]; then
(first=1; while :; do
  if [ -n "$first" ]; then
    PT_PROXY_PRESTART_FIFO=${PRESTART_GO} PT_PROXY_PRESTART_PARKED=${PRESTART_PARKED} PT_PROXY_RELEASE_ENV=${PRESTART_ENV_FILE} ${nodeOpts}${AS_BROWSER} node "$R/cdp-proxy.js"
    first=
  else
    until [ -f ${PRESTART_ENV_FILE} ]; do sleep 0.05; done
    while IFS= read -r l; do case $l in PT_BROWSER_*=*) export -- "$l";; esac; done <${PRESTART_ENV_FILE}
    ${nodeOpts}${AS_BROWSER} node "$R/cdp-proxy.js"
  fi
  echo "[pt-browser] the CDP proxy exited ($?); starting it again"
  sleep 0.5
done) &
pt_prestart_loop=$!
fi
`;
}
/** In the hold: the builder marks itself ready only once a prestarted proxy is parked (at most 30 s).
 *  One that never parks is killed with its loop (only a node started with the prestart's env, which
 *  stays in /proc/<pid>/environ) and the image is taken without a prestart: every browser made from
 *  it starts its proxy after the release, as a cold boot does, instead of carrying one stuck before
 *  its FIFO. */
const PRESTART_PARKED_WAIT = `  if [ -n "$pt_prestart" ]; then n=0; until [ -f ${PRESTART_PARKED} ] || [ $n -ge 300 ]; do sleep 0.1; n=$((n + 1)); done
    if [ ! -f ${PRESTART_PARKED} ]; then echo "[pt-browser] WARNING: the prestarted CDP proxy did not park in 30 s; this image starts its proxy after the release"
      kill -9 "$pt_prestart_loop" 2>/dev/null
      for p in $(pgrep -u kernel -f '^node ${RUN_DIR}/cdp-proxy.js'); do grep -qz '^PT_PROXY_PRESTART_FIFO=' /proc/$p/environ 2>/dev/null && kill -9 $p; done
      pt_prestart=; fi; fi
`;
/** Where a cold boot starts the proxy (after the hold and the policies): hand the prestarted proxy
 *  the create's whole env (the hold's pt_env) in root's directory, readable by the browser user, and
 *  release it, in the background: a proxy that died during the hold has no reader on the FIFO, and
 *  its loop starts a cold one from the env file, so nothing waits on the release. */
const PRESTART_RELEASE = `  (umask 077; printf '%s\\n' "$pt_env" | grep '^PT_BROWSER_' >${PRESTART_ENV_FILE}.new); chown -h root:kernel ${PRESTART_ENV_FILE}.new; chmod 640 ${PRESTART_ENV_FILE}.new; mv -f ${PRESTART_ENV_FILE}.new ${PRESTART_ENV_FILE}
  (timeout 30 sh -c 'echo go >${PRESTART_GO}' || echo "[pt-browser] WARNING: the prestarted CDP proxy did not take its release") &
`;
const HOLD_WAIT_FOR_DISPLAY = WAIT_FOR_DISPLAY.replace('[ $n -ge 100 ]', '[ $n -ge 600 ]');
const L_READY = `  : >${CAPTURE_READY}\n`;
const WARM_ANSWERED = `  w=; curl -sf -m 1 http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1 && w=1\n`;
const READY_IF_WARM = `  [ -n "$w" ] || echo "[pt-browser] WARNING: warm-up never answered"\n  cat /proc/sys/kernel/random/boot_id >/dev/null\n  : >${CAPTURE_READY}\n`;
function captureHold(display: boolean): string {
  return `if [ -n "$${CAPTURE_ENV}" ]; then
${display ? '' : `  [ -n "$${LIVE_CLASS_ENV}" ] && . $R/live.sh
`}  mkdir -p ${WARM_PROFILE} && chown -h kernel:kernel ${WARM_PROFILE}
${display ? `${HOLD_WAIT_FOR_DISPLAY}\n  DISPLAY=${X_DISPLAY} ` : '  '}${AS_BROWSER} /usr/bin/chromium $(cat $R/chromium.flags) --user-data-dir=${WARM_PROFILE} ${CHROMIUM_START_URL} &
  c=$! i=0
  until curl -sf -m 1 http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1 ${display ? '|| ! kill -0 $c 2>/dev/null ' : ''}|| [ $i -ge 600 ]; do sleep 0.1; i=$((i + 1)); done
${display ? WARM_ANSWERED : ''}  kill -9 $c
  ${KC}
  rm -rf ${WARM_PROFILE}
  ${READ_CHROMIUM}
  mkfifo ${CAPTURE_GO}
${PRESTART_PARKED_WAIT}${display ? READY_IF_WARM : L_READY}  bash -c 'exec 4<>${CAPTURE_GO}; while :; do read -r -t 0.02 -u 4 _ && break; while read -r l; do case $l in *${START_ENV}=*) break 2;; esac; done <${PT_ENV_FILE}; done' 2>/dev/null
  rm -f ${CAPTURE_GO}
  . $R/env-wait.sh
  while IFS= read -r l; do case $l in PT_BROWSER_*=*) export "$l";; esac; done <<PTENV
$pt_env
PTENV
  echo "[pt-browser] restored from the template image; starting a fresh Chromium"
fi
`;
}
/**
 * The headful display's work area, once the create's env is known (after the capture hold): the
 * fingerprint's own OS bars (fingerprint.ts WORK_AREA, which its PT_BROWSER_SCREEN names as
 * workAreaTop and workAreaBottom), not the GNOME top bar the display started with
 * (HEADFUL_WORK_AREA). A Windows fingerprint's taskbar is 48 px at the bottom: with the top bar a
 * maximized Windows window sat at screenY 32 with screen.availTop 32, which no Windows desktop
 * shows. openbox reloads its config (--reconfigure), and the wait (at most 2 s) lets _NET_WORKAREA,
 * which Chromium reads for screen.avail*, change before Chromium starts. A display not up yet (a
 * cold boot) reads the file when it starts. Only digits are used, at most 4 each and without a
 * leading zero, else nothing changes: dash reads 08 in $(( )) as a bad octal number and exits the
 * shell, and this script is sourced by the supervisor, so that would stop every Chromium.
 */
const HEADFUL_WORK_AREA_FROM_ENV = `t=\${PT_BROWSER_SCREEN#*workAreaTop=} b=\${PT_BROWSER_SCREEN#*workAreaBottom=}
t=\${t%%[!0-9]*} b=\${b%%[!0-9]*}
case "$t" in 0?*) t=;; esac; case "$b" in 0?*) b=;; esac
if [ -n "$t" ] && [ -n "$b" ] && [ \${#t} -le 4 ] && [ \${#b} -le 4 ] && [ "$t/$b" != "${HEADFUL_WORK_AREA.top}/${HEADFUL_WORK_AREA.bottom}" ]; then
  m="<margins><top>$t</top><bottom>$b</bottom></margins>"
  sed "s#</openbox_config>#$m&#" ${OPENBOX_RC} >$o.new; grep -q margins $o.new || echo "<openbox_config>$m</openbox_config>" >$o.new
  mv -f $o.new $o
  if DISPLAY=${X_DISPLAY} ${AS_BROWSER} openbox --reconfigure 2>/dev/null; then
    h=$((${HEADFUL_SCREEN.height} - t - b)) n=0
    until DISPLAY=${X_DISPLAY} xprop -root _NET_WORKAREA 2>/dev/null | grep -q "= 0, $t, ${HEADFUL_SCREEN.width}, $h" || [ $n -ge 20 ]; do sleep 0.1; n=$((n + 1)); done
  fi
fi
`;

/**
 * Live images (browsers/liveImage.ts, browsers.live_image). A live template is derived from the
 * headless template (same rootfs, same supervisor) with a capture env that names its class
 * (LIVE_CLASS_ENV) and the class's launch identity (the PT_BROWSER_ lines Chromium's switches read).
 * Its builder does not hold before Chromium: it starts the CDP proxy and Chromium on that identity,
 * lets Chromium's first-run work settle, closes every tab, audits the profile, and is captured with
 * both running. A create restores them instead of starting them (Dev prototype 2026-12-04, managed
 * US headless, with the kills below: first CDP 2.99 s to 1.51 s, n = 20 and 8).
 *
 * At the restore it waits for the create's whole env (ENV_COMPLETE_WAIT, START=2 and SUM: a torn
 * env would leave the live Chromium with no fingerprint), points /etc/localtime at the browser's
 * zone (Chromium runs without TZ, so it follows the file), and decides. The live Chromium serves the
 * browser only when all hold: the env is whole; the control plane chose this image for it
 * (LIVE_ENV); its launch identity is the class's, byte for byte (what only a launch sets: the UA,
 * --lang, --accept-lang, the proxy's switches); no restricted CDP or console events; the image's
 * profile passed its audit; this guest's CPU is Intel (/proc/cpuinfo vendor_id GenuineIntel) with
 * RDRAND, or the create was granted any CPU (LIVE_ANY_CPU_ENV) and this guest reseeded the browser
 * process's random state itself (LIVE_RESEED); the guest's clock has caught up with the control plane's (LIVE_NOW_ENV, the create's time:
 * the host steps a restored guest's clock, and until then it reads the capture's time); and the
 * image is no older than LIVE_MAX_AGE_ENV seconds by that time (its capture time is in the image).
 * Otherwise the image's Chromium is killed and its profile wiped, and the loop starts a fresh
 * Chromium with the browser's own switches and TZ: what the regular template does.
 *
 * Random state. The kernel's pool is reseeded at every restore (host clone hygiene), and a process
 * started after it draws from it. So the renderers and the network service are always killed at
 * the restore (about +0.12 s first CDP): Chromium starts them again, as new processes, so pages'
 * crypto.getRandomValues, Math.random and randomUUID and the TLS ClientHello random and key shares
 * are each clone's own. The browser process cannot be started again that way: its random state
 * (BoringSSL's DRBG, base::RandBytes) is the image's, captured in the builder. On Intel with RDRAND,
 * BoringSSL mixes RDRAND into every draw, and three clones on Dev repeated no value (2026-12-04,
 * Haswell). Anywhere else it mixes no fresh input (with fork detection on, as here, the additional
 * data is zero), so each thread's stream is the same in every clone until its reseed, every 4096
 * draws (three CRIU restores of one Chromium 159 process image on AMD EPYC 8434P, 2026-12-14: the
 * same 17 of 17 browser-process ids). No test can prove that safe, only miss it, so other CPUs are
 * refused unless the create is granted any CPU (LIVE_ANY_CPU_ENV, liveImage.ts). Then the guest
 * makes the image's generators reseed instead of trusting them: BoringSSL's fork detection is one
 * wipe-on-fork page holding 1, which a fork hands the child as 0, and its next draw then reseeds
 * every thread from the kernel. A restore is not a fork, so LIVE_RESEED sets that page to 0 in each
 * Chromium process the restore keeps (live-profile.js reseed, reading each process's wipe-on-fork
 * mappings as they are at the restore), as soon as the env says the host has reseeded the kernel's
 * pool: before the clock wait, and before the kills below, whose new processes the browser process
 * draws tokens for. The same three restores done so (CRIU, not Cloud Hypervisor) drew 0 of 17
 * alike; on Prod's EPYC 7452 (Chromium 155) the browser process stored 1 again at its next draw:
 * it counted the fork. A guest whose browser process had no flag to set, or that could not read or
 * write a kept process's mappings, starts a fresh Chromium. The renderers and the network service
 * are set too, as far as they can be: they are killed only after the clock wait. What the image's
 * processes drew between the VM's resume and the reseed is the image's in every clone: the host's
 * restore steps up to its env write, the env wait (at most about 3 s for a torn env) and the reseed
 * itself (61-65 ms on an EPYC 7452 guest), all before any client is let in. The giga check browsers.live_image_randomness compares clones on Intel and, with the
 * grant, on any CPU.
 *
 * What stays shared (the residual risk of a live image). Every process the restore does not start
 * again is a copy of the image's: the browser process, the zygote (every renderer is forked from it,
 * as in any Chromium), the GPU and storage utility processes, and the CDP proxy's node. So each one's
 * address-space layout (ASLR) is the same in every clone of one host's image: a tenant who reads its
 * own browser's /proc/<pid>/maps knows where those processes' code and heaps sit in every other
 * tenant's browser restored from that image, which spares an exploit chain against them its ASLR
 * bypass. Their user-space random state is cloned too: the Chromium processes' as above (BoringSSL's
 * generators reseeded under the any-CPU grant; what is not BoringSSL's, such as PartitionAlloc's and
 * V8's own seeds, never); node's OpenSSL state in the proxy, which therefore draws its one secret from /dev/urandom
 * (guest/cdp-proxy.cjs hide). No tenant can make a sandbox of its own from a live template
 * (api/sandboxes.ts: the browsers service only), and the image is baked again within
 * browsers.live_image_max_age_hours, which bounds how long one layout is shared.
 *
 * Network state. The builder's Chromium makes startup requests (on CfT 159 locally: the spelling
 * dictionary from gvt1.com, www.google.com/async/folae, whose answer carries Report-To) and keeps
 * what they leave. Before the capture the builder clears its cookies and HTTP cache over CDP and
 * kills its network service (live-profile.js clean, KILL_NETWORK: the in-memory Reporting and NEL
 * state, sockets and network quality go), and the audit refuses an image whose profile still holds
 * a cookie, a cache entry, or a NEL or Reporting row.
 *
 * Profile. What Chromium wrote into its profile in the builder is every clone's: no UMA client id
 * (the image's Chromium runs without --metrics-recording-only), browser sign-in off by managed
 * policy (LIVE_POLICY: no Dice header carries the profile's device id to Google), no GCM check-in;
 * the audit refuses an image that has any. The entropy sources, the enterprise profile GUID and the
 * sign-in device id are made at Chromium's start and stay in the live process's memory, shared but
 * never sent (no metrics upload, no variations header, no enterprise reporting, no Dice). The live
 * process writes them back into the profile, so every Chromium started on that profile afterwards
 * starts on one they were removed from (live-profile.js scrub) and makes its own: a restart or a
 * crash in the clone (this loop), and a cold boot of the browser's disk after a stop that kept no
 * memory or an archive, which runs the regular supervisor (its loop scrubs once on LIVE_MARK, which
 * the release leaves in the profile). The image is baked again before
 * browsers.live_image_max_age_hours (liveImage.ts).
 */
export const LIVE_CLASS_ENV = 'PT_BROWSER_LIVE_CLASS';
/** In the env of a create the control plane gave a live image ("1"). */
export const LIVE_ENV = 'PT_BROWSER_LIVE';
/** The oldest the image may be, in seconds since its capture. */
export const LIVE_MAX_AGE_ENV = 'PT_BROWSER_LIVE_MAX_AGE_S';
/** The control plane's clock at the create, in Unix seconds: the image's age is counted to it, and
 *  the guest's clock must have caught up with it (within LIVE_CLOCK_SLACK_S) before the release. */
export const LIVE_NOW_ENV = 'PT_BROWSER_LIVE_NOW';
/** In the env of a create granted any CPU ("1", liveImage.ts): the guest reseeds the image's random
 *  state (LIVE_RESEED), and a CPU that is not Intel with RDRAND serves once it has. Alone it lets
 *  nothing in: the guest's own reseed must succeed. */
export const LIVE_ANY_CPU_ENV = 'PT_BROWSER_LIVE_ANY_CPU';
const LIVE_CLOCK_SLACK_S = 30;
/** How long the restore waits for the host to step the guest's clock, in 20 ms reads (5 s). */
const LIVE_CLOCK_READS = 250;
/** Left in the profile by a live image's release (as the browser user): the regular supervisor,
 *  which runs a cold boot of the browser's disk, scrubs the profile before its first Chromium and
 *  removes it, so that Chromium makes identifiers of its own instead of the image's. */
export const LIVE_MARK = `${PROFILE_DIR}/.pt-live-image`;
/** Browser sign-in off: the profile's sign-in device id, the same in every clone, never goes out. */
export const LIVE_POLICY_FILE = '/etc/opt/chrome_for_testing/policies/managed/pt-live.json';
export const LIVE_POLICY = { BrowserSignin: 0 } as const;
/** The launch identity a live builder's env carries (liveImage.ts liveClassEnv): unset before the
 *  create's env is exported, so a line the create does not send is not the builder's. */
export const LIVE_BUILDER_KEYS = ['PT_BROWSER_UA', 'PT_BROWSER_LANG', 'PT_BROWSER_ACCEPT_LANG', LAUNCH_FLAGS_ENV,
  'PT_BROWSER_SCREEN', 'PT_BROWSER_WINDOW', 'PT_BROWSER_WINDOW_POS'] as const;
const LIVE_ENV_LOAD = `unset ${LIVE_BUILDER_KEYS.join(' ')}; while IFS= read -r l; do case $l in PT_BROWSER_*=*) export "$l";; esac; done <$R/env`;
/** How long the builder lets Chromium's first-run work settle before the capture (the prototype's). */
const LIVE_SETTLE_S = 10;
/** Until Chromium has written its profile's Preferences (about 10 s after its start, CfT 159 locally:
 *  ImportantFileWriter's delay), at most 30 s: the audit reads the files, not Chromium's memory. */
export const liveProfileWait = (dir: string) =>
  `i=0; until [ -f ${dir}/Default/Preferences ] && [ -f "${dir}/Local State" ] || [ $i -ge 300 ]; do sleep 0.1; i=$((i + 1)); done`;
/** Builtins only: a fork per process cost 0.55 s at a restore (2026-12-04). */
const KILL_CHROMIUM_FN = `pt_kc() { for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium*|chrome*) kill -9 \${d#/proc/} 2>/dev/null;; esac; done; }`;
/** Chromium's processes whose command line has one of `patterns` (grep -F), killed; with `record`,
 *  each killed pid is written to that file too. */
const killChromium = (patterns: string[], record?: string) => `p=; for d in /proc/[0-9]*; do n=; read -r n <$d/comm 2>/dev/null; case $n in chromium*|chrome*|exe) p="$p $d/cmdline";; esac; done
  [ -n "$p" ] && for f in $(grep -l -a -F ${patterns.map((x) => `-e ${x}`).join(' ')} $p 2>/dev/null); do f=\${f#/proc/}; f=\${f%/cmdline}; kill -9 $f 2>/dev/null${record ? ` && echo $f >>${record}` : ''}; done`;
/** The renderers and the network service, by their command lines (LIVE_SH: always at a restore).
 *  Their pids go to $R/live-killed: the CDP proxy makes the first tab only once Chromium no longer
 *  lists them (guest/cdp-proxy.cjs liveApply). A tab made before Chromium has seen its spare
 *  renderer die can be put in that dead process and never load (3 creates in 7 under load, CfT 159
 *  locally, 2026-12-04; none with the wait). */
export const KILL_RESEEDED = killChromium(['--type=renderer', 'network.mojom.NetworkService'], '$R/live-killed');
/** The network service alone (the builder, before the capture: its in-memory state goes). */
export const KILL_NETWORK = killChromium(['network.mojom.NetworkService']);
/** At a restore granted any CPU (LIVE_ANY_CPU_ENV): the image's Chromium processes reseed their
 *  random state (live-profile.js reseed, the header above); $rs says whether every one will. As root,
 *  as soon as the env is in (the host reseeds the kernel's pool before it writes it), before the
 *  clock wait and before KILL_RESEEDED. */
export const LIVE_RESEED = `rs=; [ "$${LIVE_ANY_CPU_ENV}" = 1 ] && node $R/live-profile.js reseed && rs=1`;
/** The live decision (LIVE_SH): why the image's Chromium may not serve this browser, empty when it
 *  may. Reads the exported create env, $cls (the builder's identity), $whole, $clock, $rs and $R. */
export const LIVE_WHY = `why=
  [ -n "$whole" ] || why="$why env"
  [ "$${LIVE_ENV}" = 1 ] || why="$why not-chosen"
  [ "$PT_BROWSER_UA|$PT_BROWSER_LANG|$PT_BROWSER_ACCEPT_LANG|$${LAUNCH_FLAGS_ENV}" = "$cls" ] || why="$why class"
  [ -z "$${CDP_ACCESS_ENV}$${CONSOLE_EVENTS_ENV}" ] || why="$why options"
  [ -f $R/live-unsafe ] && why="$why profile"
  v=$(sed -n 's/^vendor_id[[:space:]]*:[[:space:]]*//p' /proc/cpuinfo | head -n 1)
  if [ -z "$rs" ]; then
    [ "$v" = GenuineIntel ] || why="$why vendor:\${v:-unknown}"
    grep '^flags' /proc/cpuinfo | grep -qw rdrand || why="$why no-rdrand"
  fi
  n=$${LIVE_NOW_ENV} b=$(cat $R/live-built 2>/dev/null) a=
  case $n in ''|*[!0-9]*) n= why="$why clock:none";; *) [ -n "$clock" ] || why="$why clock:behind";; esac
  [ -n "$b" ] && [ -n "$n" ] && a=$((n - b))
  [ -n "$a" ] && [ "$a" -le "\${${LIVE_MAX_AGE_ENV}:-0}" ] 2>/dev/null || why="$why age:\${a:-unknown}s"`;
/** Until the guest's clock reads the control plane's time (LIVE_NOW_ENV) less LIVE_CLOCK_SLACK_S,
 *  at most LIVE_CLOCK_READS reads 20 ms apart; $clock says whether it did. */
export const LIVE_CLOCK = `clock= i=0
  case $${LIVE_NOW_ENV} in ''|*[!0-9]*) ;; *) while :; do [ "$(date +%s)" -ge $(($${LIVE_NOW_ENV} - ${LIVE_CLOCK_SLACK_S})) ] && { clock=1; break; }; i=$((i + 1)); [ $i -ge ${LIVE_CLOCK_READS} ] && break; sleep 0.02; done;; esac`;
/** The timezone the create drew, as /etc/localtime (renamed into place, so a reader never sees it
 *  missing); a name that is not a zone file is UTC, as Chromium takes an unknown TZ. */
export const LIVE_ZONE = `z=$PT_BROWSER_TZ; case $z in ''|/*|*..*) z=UTC;; esac; [ -f /usr/share/zoneinfo/$z ] || z=UTC
  ln -sfn /usr/share/zoneinfo/$z /etc/localtime.pt && mv -f /etc/localtime.pt /etc/localtime`;
/**
 * No IPv6 duplicate address detection in the guest, on every interface (`all` and `default` too).
 * A restore bounces eth0 to stamp the clone's MAC (host-agent setGuestMAC), and the kernel re-adds
 * the link-local address tentative; DAD then clears the flag 1-2 s later, while Chromium already
 * runs, and Chromium's address tracker reads that as a network change: a first navigation still
 * loading fails with net::ERR_NETWORK_CHANGED (its document answered, its load event never comes).
 * The MAC, and so the address, is host-allocated and unique per clone, so there is nothing to
 * detect. The host agent and the guest agent write eth0's value before the bounce on hosts that run
 * them from the 2026-12-05 fix on; the supervisor writes it too, before the capture hold, so the
 * template's memory image already has it and a restore skips DAD whatever its host runs (measured
 * on hosts without that fix: 3 of 12 fresh browsers failed their first page load this way).
 */
export const NO_DAD = 'for f in /proc/sys/net/ipv6/conf/*/accept_dad; do echo 0 >$f; done 2>/dev/null';
/**
 * The browser's root disk without journal barriers: an fsync waits for its journal commit to be
 * written, not for the disk to flush it. Chromium fsyncs its profile files (preferences, cookies,
 * network state) as a fresh browser starts and as its first page loads, and in a restored guest a
 * flush waits behind the disk's reads, so a first page's request sat behind those fsyncs: with its
 * threads in D on jbd2_log_wait_commit, a fresh browser sent its first page's request 0.6 s (median)
 * and up to 8.2 s after the navigation began, against 0.09 s and at most 0.8 s with this mount (Dev,
 * 2026-12-06, direct browsers, 12 sites; a later navigation in the same browser: 6 ms). The disk
 * goes with the browser: a pause keeps the guest's memory with it, a saved profile is an archive
 * (profileArchive.ts), and nothing reads the disk after a host crash. The runners' VMs mount theirs
 * the same way (runners/images/run-job.sh). Set before the capture hold, so a restore keeps it.
 * Nothing a page can read changes. Never fatal: a mount that refuses it leaves the disk as it was.
 */
export const ROOT_NO_BARRIER = 'mount -o remount,barrier=0 / 2>/dev/null || echo "[pt-browser] the root disk keeps its journal barriers"';
const LIVE_SH = `${KILL_CHROMIUM_FN}
${NO_DAD}
${ROOT_NO_BARRIER}
mkdir -p ${LIVE_POLICY_FILE.replace(/\/[^/]+$/, '')} && echo '${JSON.stringify(LIVE_POLICY)}' >${LIVE_POLICY_FILE} || exit 1
${WRITE_BASE_POLICY} || exit 1
sed 's/--metrics-recording-only//' $R/chromium.flags >$R/live.flags || exit 1
mkdir -m 700 $R/live && chown kernel:kernel $R/live || exit 1
cls="$PT_BROWSER_UA|$PT_BROWSER_LANG|$PT_BROWSER_ACCEPT_LANG|$${LAUNCH_FLAGS_ENV}"
(while :; do
  ${AS_BROWSER} node $R/cdp-proxy.js
  echo "[pt-browser] the CDP proxy exited ($?); starting it again"
  sleep 0.5
done) &
(while :; do
  pt_kc
  rm -f ${PROFILE_DIR}/Singleton*
  if [ -f $R/released ]; then
    ${LIVE_ENV_LOAD}
    [ -f $R/wipe ] && rm -rf ${PROFILE_DIR}/* $R/wipe
    [ -z "$${CDP_ACCESS_ENV}" ] || { mkdir -p ${RESTRICTED_POLICY_FILE.replace(/\/[^/]+$/, '')} && echo '${JSON.stringify(restrictedPolicy(CHROMIUM_CDP_PORT))}' >${RESTRICTED_POLICY_FILE}; } || { sleep 1; continue; }
    ${AS_BROWSER} node $R/live-profile.js scrub ${PROFILE_DIR}
  fi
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
  env \${PT_BROWSER_TZ:+"TZ=$PT_BROWSER_TZ"} $e ${AS_BROWSER} /usr/bin/chromium $(cat $R/live.flags) ${CHROMIUM_START_URL} ${FINGERPRINT_FLAGS} $x &
  c=$!
  bash $R/watch.sh $c &
  w=$!
  wait $c
  echo "[pt-browser] Chromium exited ($?); starting it again"
  kill $w 2>/dev/null
  [ -f $R/restart ] && rm -f $R/restart || sleep 1
done) &
i=0; until curl -sf -m 1 http://127.0.0.1:${CHROMIUM_CDP_PORT}/json/version >/dev/null 2>&1 || [ $i -ge 600 ]; do sleep 0.1; i=$((i + 1)); done
sleep ${LIVE_SETTLE_S}
node $R/live-profile.js close ${CHROMIUM_CDP_PORT}
node $R/live-profile.js clean ${CHROMIUM_CDP_PORT}
${KILL_NETWORK}
sleep 2
${liveProfileWait(PROFILE_DIR)}
${AS_BROWSER} node $R/live-profile.js audit ${PROFILE_DIR} >$R/live-unsafe 2>&1 && rm -f $R/live-unsafe
[ -f $R/live-unsafe ] && echo "[pt-browser] WARNING: this live image's profile is not safe to share; every restore starts a fresh Chromium: $(cat $R/live-unsafe)"
date +%s >$R/live-built
cat /proc/sys/kernel/random/boot_id >/dev/null
mkfifo ${CAPTURE_GO}
: >${CAPTURE_READY}
bash -c 'exec 4<>${CAPTURE_GO}; while :; do read -r -t 0.02 -u 4 _ && break; while read -r l; do case $l in *${START_ENV}=*) break 2;; esac; done <${PT_ENV_FILE}; done' 2>/dev/null
rm -f ${CAPTURE_GO}
. $R/env-wait.sh
whole=; pt_env_ok "$pt_env" && whole=1
(umask 077; printf '%s\\n' "$pt_env" | grep '^PT_BROWSER_' >$R/env)
${LIVE_ENV_LOAD}
${LIVE_RESEED}
${LIVE_CLOCK}
${LIVE_ZONE}
${LIVE_WHY}
if [ -n "$why" ]; then m=restart; : >$R/wipe; : >$R/restart
else m=live; ${KILL_RESEEDED}
fi
printf '%s\\n' "$PT_BROWSER_FP" >$L/fp.new && mv -f $L/fp.new $L/fp
grep -E '^(${CDP_ACCESS_ENV}|${CONSOLE_EVENTS_ENV}|${ACTION_SPEED_ENV}|${REDUCED_MOTION_ENV})=' $R/env >$R/live-opts.new; chmod 644 $R/live-opts.new && mv -f $R/live-opts.new $R/live-opts
echo $m >$R/live-mode
${AS_BROWSER} touch ${LIVE_MARK}
: >$R/released
[ $m = restart ] && pt_kc
echo "[pt-browser] restored from a live image: $m$why"
wait
exit
`;

/** A supervisor's display (headful) and capture hold, as files of the guest bundle (brotli, then
 *  base64) that it sources from the run directory, which is root's and made afresh at every start:
 *  inline, they put the headful entrypoint over the cap it had then (TEMPLATE_CMD_MAX, 16384
 *  characters) once the restricted-CDP policy joined it, and the headless one too once its template
 *  became a spec build (which writes the entrypoint as one Containerfile line). A global template's
 *  cap is TEMPLATE_ENTRYPOINT_MAX_GLOBAL now, its spec line SPEC_LINE_MAX_BYTES. Sourced, the
 *  hold's exports reach the supervisor as inline. */
const guestScripts = (display: boolean, capture: boolean): Record<string, string> => ({
  ...(display ? { 'display.sh': HEADFUL_DISPLAY, 'workarea.sh': HEADFUL_WORK_AREA_FROM_ENV } : {}), ...(capture ? { 'hold.sh': captureHold(display) } : {}),
  ...(capture && !display ? { 'live.sh': LIVE_SH, 'live-profile.js': shrinker.transformSync(LIVE_PROFILE_JS) } : {}),
});

/** Session recording (recordings.ts): while the create's recorder file is in the launch directory
 *  (recordingGuest.ts REC_JS_FILE, root's), it runs as uid and gid 64999 (recordingGuest.ts REC_UID,
 *  no account and no other process: not `nobody`, which the proxy forwarder runs as) at nice 10,
 *  restarted on its own; a guest without the file starts nothing. After the capture hold, so a
 *  template's builder never has one. */
const RECORDER_LOOP = `(while :; do
  [ -f $L/rec.js ] && { setpriv --reuid=64999 --regid=64999 --clear-groups -- nice -n 10 node $L/rec.js $L/rec.json; echo "[pt-browser] the recorder exited ($?)"; }
  sleep 1
done) &
`;

/**
 * What the template runs instead of the image's entrypoint (which starts a display server,
 * dbus, an audio server, a WebDriver server and an HTTP API that runs commands as root, none of
 * which a headless CDP browser needs). Two things run as the image's unprivileged user, and one as root:
 *
 * - Chromium, restarted within a second of exiting, at once when the create asked for the restart
 *   (RESTART_NOW_FILE). What is left of an earlier one is killed and its profile lock removed
 *   first. Open tabs are lost either way.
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
 * The headful browser's adds its display (HEADFUL_DISPLAY), starts Chromium on it, and loads the
 * display stream's bridge (SCREEN_BRIDGE) into the CDP proxy's process, ahead of the proxy, whose
 * own code and command line stay those of every browser (the watch kills a proxy by them).
 *
 * Every Chromium starts on CHROMIUM_START_URL (about:blank), never its New Tab page. A restricted
 * browser's managed policy (RESTRICTED_POLICY_FILE) is written before Chromium first starts, once
 * the env is known (after the capture hold for a guest restored from the template's image). So is a
 * managed-proxy browser's DNS-over-HTTPS policy (DOH_ENV, DOH_POLICY). The CDP proxy keeps a page
 * open from then on (guest/cdp-proxy.cjs, part 5).
 *
 * Each Chromium start reads the browser's launch settings (LAUNCH_DIR): its extra flags and env,
 * and, for a browser with a proxy, starts the proxy forwarder as `nobody` first (once; it is
 * restarted on its own when it exits). A browser without them starts as before. They come after
 * the fingerprint's switches and TZ, so they win; a browser with a fingerprint gets none for its
 * languages or timezone (service.ts setUpProxy), only the proxy's own.
 *
 * A Windows fingerprint's create env names its font set (fontPersona.ts FONTS_ENV): Chromium starts
 * with that set's fontconfig file from the guest bundle (FONTCONFIG_FILE) and Segoe UI as its UI
 * font (--system-font-family, one argument), and only a value of FONT_SETS does that. The headful display takes the fingerprint's work area once the env is
 * known (HEADFUL_WORK_AREA_FROM_ENV).
 */
function supervisor(flags: readonly string[], camoFlags: readonly string[], fingerprintFlags: string, display: boolean, capture: boolean): string {
  return `exec >>${APP_LOG} 2>&1
R=${RUN_DIR} L=${LAUNCH_DIR}
${NO_DAD}
${ROOT_NO_BARRIER}
${KC}(){ ${KILL_CHROMIUM}; }
${DROP_IMAGE_CA}
rm -rf $R; [ -L ${PROFILE_DIR} ] && rm -f ${PROFILE_DIR}
[ -L ${WBA_DIR} ] && rm -f ${WBA_DIR}
mkdir -p ${PROFILE_DIR} $R $L ${WBA_DIR} || exit 1
chmod 711 $L
chmod 700 ${WBA_DIR}
echo ${guestBundle(flags, camoFlags, guestScripts(display, capture))} | base64 -d | node -e "const fs=require('fs'),f=JSON.parse(require('zlib').brotliDecompressSync(fs.readFileSync(0)));for(const k in f)fs.writeFileSync(process.argv[1]+'/'+k,f[k])" $R || exit 1
sh $R/policy.sh
${WRITE_DOWNLOADS_POLICY}
${WRITE_BASE_POLICY} || exit 1
mkfifo $R/tick
chown -h kernel:kernel ${HOME_DIR} ${PROFILE_DIR} || exit 1
mkdir -m 700 $R/fit-state && chown -h kernel:kernel $R/fit-state || exit 1
bash $R/watch.sh logs &
(while :; do
  if [ -f ${WBA_CONFIG} ]; then rm -f ${WBA_READY}; node $R/wba-signer.js ${WBA_CONFIG} ${WBA_READY}; fi
  sleep 1
done) &
(while :; do
  [ -f $L/captcha-agent.cjs ] && node $L/captcha-agent.cjs $L/captcha.json
  sleep 1
done) &
${display ? `. $R/display.sh\n` : ''}${capture ? proxyPrestartLoop(display ? `NODE_OPTIONS=--require=${SCREEN_BRIDGE} ` : '') : ''}${capture ? `. $R/hold.sh\n` : ''}${display ? `. $R/workarea.sh\n` : ''}${WRITE_RESTRICTED_POLICY}${WRITE_DOH_POLICY}${RECORDER_LOOP}${capture ? `if [ -n "$pt_prestart" ]; then\n${PRESTART_RELEASE}else\n` : ''}(while :; do
  ${display ? `NODE_OPTIONS=--require=${SCREEN_BRIDGE} ` : ''}${AS_BROWSER} node $R/cdp-proxy.js
  echo "[pt-browser] the CDP proxy exited ($?); starting it again"
  sleep 0.5
done) &${capture ? '\nfi' : ''}
while :; do
  ${KC}
  rm -f ${PROFILE_DIR}/Singleton*
  [ -f ${LIVE_MARK} ] && [ -f $R/live-profile.js ] && ${AS_BROWSER} sh -c 'node $0/live-profile.js scrub $1 && rm -f $2' $R ${PROFILE_DIR} ${LIVE_MARK}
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
  u=; case "$${FONTS_ENV}" in ${FONT_SETS.join('|')}) e="FONTCONFIG_FILE=$R/fontconfig-$${FONTS_ENV}.conf $e" u="--system-font-family=${SYSTEM_FONT}";; esac
  cf=chromium.flags; case "$${CAMO_ENV}" in 3|4) cf=chromium-camo3.flags;; esac
  for s in $R/flags-*.sh; do [ -f "$s" ] && . "$s"; done
${display ? `${BEFORE_HEADFUL_START}\n  DISPLAY=${X_DISPLAY} ` : '  '}TZ="\${PT_BROWSER_TZ:-UTC}" env $e ${AS_BROWSER} /usr/bin/chromium $(cat $R/$cf) ${CHROMIUM_START_URL} \${u:+"$u"} ${fingerprintFlags} $x &
  c=$!
  bash $R/watch.sh $c &
  w=$!
  wait $c
  echo "[pt-browser] Chromium exited ($?); starting it again"
  kill $w 2>/dev/null
  rm $R/restart 2>/dev/null || sleep 1
done`;
}

export const BROWSER_SUPERVISOR = supervisor(CHROMIUM_FLAGS, CHROMIUM_FLAGS_CAMO3, FINGERPRINT_FLAGS, false, true);
/** The headful browser's: the same, plus its display, and Chromium drawing on it. */
export const HEADFUL_SUPERVISOR = supervisor(HEADFUL_FLAGS, HEADFUL_FLAGS_CAMO3, HEADFUL_FINGERPRINT_FLAGS, true, true);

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

/** The end of a template's name: its recipe and the guest contract (guestContract.ts), what the
 *  platform itself puts into every guest a host builds. */
export const recipeHash = (recipe: object, contract = GUEST_CONTRACT): string =>
  createHash('sha256').update(JSON.stringify({ ...recipe, contract })).digest('hex').slice(0, 8);

/** The global template, named from the pin and the recipe: an install already holding
 *  an older recipe's template builds this one rather than reusing the old one by name. */
export const BROWSER_TEMPLATE = `${BROWSER_TEMPLATE_PREFIXES[0]}${BROWSER_IMAGE.split('@sha256:')[1].slice(0, 8)}-${
  recipeHash(BROWSER_RECIPE)}`;

/** Body for POST /v1/templates/from-spec (global, admin only). */
export const BROWSER_TEMPLATE_BUILD = { global: true, name: BROWSER_TEMPLATE, ...BROWSER_RECIPE } as const;

/** The headful template's build steps on its image (a spec build, POST /v1/templates/from-spec):
 *  - Xtigervnc out of TIGERVNC_DEB, checked by sha256 and by ldd, and the image's terminals and
 *    neko (a WebRTC streamer with default passwords, which nothing here starts) removed, so
 *    nothing on the display opens a shell;
 *  - the display stream's bridge (SCREEN_BRIDGE), the zoom reset (ZOOM_RESET), the managed policy
 *    (SCREEN_POLICY_FILE) and the window manager's config (guest/openbox-rc.xml), root's and 0644.
 *  In the build, not the entrypoint: nothing is fetched at boot, and the entrypoint's cap
 *  (TEMPLATE_ENTRYPOINT_MAX_GLOBAL) is not touched by any of it. */
const b64 = (s: string) => Buffer.from(s).toString('base64');
const HEADFUL_STEPS = [
  {
    op: 'run',
    cmd: `set -e; D=/tmp/pt-xvnc; mkdir -p $D; for u in ${TIGERVNC_DEB.urls.map((u) => `'${u}'`).join(' ')}; do `
      + `curl -fsSL --retry 5 --retry-all-errors -o $D/x.deb "$u" && echo '${TIGERVNC_DEB.sha256}  '$D/x.deb | sha256sum -c - && break; rm -f $D/x.deb; done; `
      + `echo '${TIGERVNC_DEB.sha256}  '$D/x.deb | sha256sum -c -; dpkg-deb -x $D/x.deb $D/x; `
      + 'install -m 755 $D/x/usr/bin/Xtigervnc /usr/bin/Xtigervnc; rm -rf $D; '
      + "if ldd /usr/bin/Xtigervnc | grep 'not found'; then exit 1; fi; "
      + 'rm -rf /usr/bin/neko /etc/neko /etc/alternatives/x-terminal-emulator; '
      + 'for t in xterm lxterm uxterm koi8rxterm x-terminal-emulator; do rm -f /usr/bin/$t; done',
  },
  { op: 'copy', content_b64: b64(guestFile('screen.cjs')), dst: SCREEN_BRIDGE, mode: '644' },
  { op: 'copy', content_b64: b64(guestFile('unzoom.cjs')), dst: ZOOM_RESET, mode: '644' },
  { op: 'copy', content_b64: b64(JSON.stringify(screenPolicy(CHROMIUM_CDP_PORT))), dst: SCREEN_POLICY_FILE, mode: '644' },
  { op: 'copy', content_b64: b64(guestFile('openbox-rc.xml')), dst: '/etc/xdg/openbox/rc.xml', mode: '644' },
] as const;

/** The headful template: its own image and supervisor, the same sandbox shape, built from the
 *  image and HEADFUL_STEPS (POST /v1/templates/from-spec, which reads the capture condition as
 *  capture_condition only). Bigger than the headless one: 2.67 GB unpacked against 2.21 GB and
 *  its 163 MB of fonts. */
const HEADFUL_RECIPE = {
  base_image: HEADFUL_IMAGE,
  steps: HEADFUL_STEPS,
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
  recipeHash(HEADFUL_RECIPE)}`;

export const HEADFUL_TEMPLATE_BUILD = { global: true, name: HEADFUL_TEMPLATE, ...HEADFUL_RECIPE } as const;

/** Everything a create of one kind needs: the template it runs on, the names an earlier recipe
 *  of that kind had, the build body and the templates route it goes to, and the sandbox size. */
export const BROWSER_KINDS = {
  headless: { template: BROWSER_TEMPLATE, prefixes: BROWSER_TEMPLATE_PREFIXES, build: BROWSER_TEMPLATE_BUILD, route: '/from-spec', sandbox: BROWSER_SANDBOX },
  headful: { template: HEADFUL_TEMPLATE, prefixes: HEADFUL_TEMPLATE_PREFIXES, build: HEADFUL_TEMPLATE_BUILD, route: '/from-spec', sandbox: HEADFUL_SANDBOX },
} as const satisfies Record<BrowserKind, unknown>;

// ── a browser's size ────────────────────────────────────────────────────────

/** The sizes a browser comes in: its vCPUs, with 1 GiB of RAM per vCPU as the default's (2 vCPU,
 *  2 GiB). 2 for every org; 4 for one granted it (config.ts browserVcpuFor). Measured locally: 4 vCPU
 *  doubles a browser's actions per second (4.42 to 8.88) and cuts its page loads 588 to 131 ms. */
export const BROWSER_VCPUS = [2, 4] as const;
export type BrowserVcpu = typeof BROWSER_VCPUS[number];
export const DEFAULT_BROWSER_VCPU: BrowserVcpu = 2;

/** A sized template's name starts with this, then the kind's own prefix ("vcpu4-browser-",
 *  "vcpu4-headful-browser-"). None of the default size's prefixes matches it (a LIKE 'browser-%' or
 *  'headful-browser-%' never sees it), so a sized template never serves a default-size create as its
 *  "previous" template, nor the other way round. */
export const sizedPrefix = (vcpu: BrowserVcpu, kindPrefix: string) => `vcpu${vcpu}-${kindPrefix}`;

type BrowserSpec = {
  template: string; prefixes: readonly string[]; build: Record<string, unknown> & { name: string };
  route: '/from-spec'; sandbox: { cpu: number; ram_mb: number; disk_gb: number };
};
/** A kind's template at another size: the same recipe with the size's defaults, so its stateful capture
 *  (each host's memory image, which a create restores only at the exact size it was taken at) is that
 *  size's. Its own name (the recipe hash) and its own prefix. */
function sizedSpec(kind: BrowserKind, vcpu: BrowserVcpu): BrowserSpec {
  const base = BROWSER_KINDS[kind];
  const sandbox = { cpu: vcpu, ram_mb: (base.sandbox.ram_mb / base.sandbox.cpu) * vcpu, disk_gb: base.sandbox.disk_gb };
  const recipe = { ...(kind === 'headful' ? HEADFUL_RECIPE : BROWSER_RECIPE), default_cpu: sandbox.cpu, default_ram_mb: sandbox.ram_mb };
  const prefix = sizedPrefix(vcpu, base.prefixes[0]);
  const image = kind === 'headful' ? HEADFUL_IMAGE : BROWSER_IMAGE;
  const template = `${prefix}${image.split('@sha256:')[1].slice(0, 8)}-${recipeHash(recipe)}`;
  return { template, prefixes: [prefix], build: { global: true, name: template, ...recipe }, route: '/from-spec', sandbox };
}
const SIZED: Record<BrowserKind, Record<BrowserVcpu, BrowserSpec>> = {
  headless: { 2: BROWSER_KINDS.headless, 4: sizedSpec('headless', 4) },
  headful: { 2: BROWSER_KINDS.headful, 4: sizedSpec('headful', 4) },
};
/** Everything a create of one kind and size needs (BROWSER_KINDS at the default size). */
export const browserSpec = (kind: BrowserKind, vcpu: BrowserVcpu = DEFAULT_BROWSER_VCPU): BrowserSpec => SIZED[kind][vcpu] ?? BROWSER_KINDS[kind];
/** Every global browser template's prefix, every size's: what marks a template as a browser's. */
export const ALL_BROWSER_TEMPLATE_PREFIXES: readonly string[] = [
  ...BROWSER_TEMPLATE_PREFIXES, ...HEADFUL_TEMPLATE_PREFIXES,
  ...BROWSER_VCPUS.filter((v) => v !== DEFAULT_BROWSER_VCPU).flatMap((v) => [sizedPrefix(v, BROWSER_TEMPLATE_PREFIXES[0]), sizedPrefix(v, HEADFUL_TEMPLATE_PREFIXES[0])]),
];

/** The kind a browser is, read off its sandbox's template name, any size. */
export const kindOfTemplate = (name: string | null | undefined): BrowserKind =>
  name && [HEADFUL_TEMPLATE_PREFIXES[0], ...BROWSER_VCPUS.map((v) => sizedPrefix(v, HEADFUL_TEMPLATE_PREFIXES[0]))].some((p) => name.startsWith(p)) ? 'headful' : 'headless';

/** How long a read's probe (oneCdpProbe) keeps asking inside the guest. Counted from when the
 *  probe's node process has started, so the spawn itself never eats into it. */
export const READ_PROBE_WINDOW_S = 4;
/** How long one ask of a read's probe waits for Chromium's answer. A Chromium busy for a moment
 *  (starting its first pages right after a create, a heavy page) answers late, not never. */
export const READ_PROBE_ATTEMPT_MS = 3_000;

/** Does a CDP client get through? What a read of a running browser asks the guest
 *  (browsers/service.ts checkedView), and what decides `running` against `unresponsive`.
 *  One slow or missed ask is not enough: an ask may wait READ_PROBE_ATTEMPT_MS for its answer, and
 *  a second one starts while READ_PROBE_WINDOW_S lasts. A healthy browser busy for a moment used to
 *  read `unresponsive` (one ask, two seconds, inside a one-second window: Dev 2026-12-05, 2.9 s
 *  after a create, while every page it loaded answered 200), and the dashboard closed its live
 *  view on that read. A Chromium that is really gone still reads `unresponsive`, after at most
 *  READ_PROBE_WINDOW_S plus one ask. */
export function oneCdpProbe(): { cmd: string[]; timeoutMs: number } {
  return {
    cmd: cdpProbeCmd(READ_PROBE_WINDOW_S, READ_PROBE_ATTEMPT_MS),
    timeoutMs: READ_PROBE_WINDOW_S * 1_000 + READ_PROBE_ATTEMPT_MS + CDP_PROBE_EXEC_SLACK_MS,
  };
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
 *  the version object and exits 0 once one does; exits 1 when the wait runs out. One ask waits
 *  `attemptMs` for its answer; an ask still open when the wait runs out finishes first. node is in
 *  this image and in the one before it, whose browsers this probe still reads. */
export function cdpProbeCmd(waitS: number, attemptMs = 2_000): string[] {
  const s = Math.max(1, Math.ceil(waitS));
  return ['sh', '-c',
    RELEASE_HOLD + `exec node -e "const end=Date.now()+${s * 1000};`
    + 'const f=()=>{let done=0;'
    + `const w=new WebSocket('ws://127.0.0.1:${BROWSER_PORT}/');`
    + 'const fin=(t)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}'
    + `if(t){console.log(t);process.exit(0)}Date.now()<end?setTimeout(f,${CDP_PROBE_POLL_MS}):process.exit(1)};`
    + `const k=setTimeout(()=>fin(),${Math.max(1, Math.round(attemptMs))});`
    + "w.onopen=()=>w.send(JSON.stringify({id:1,method:'Browser.getVersion'}));"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&JSON.stringify(r.result))};'
    + 'w.onerror=w.onclose=()=>fin()};f()"'];
}

/** What a warm-pool fill's browser must resolve before it is claimable (poolNameProbeCmd): a name every
 *  browser's network reaches, the one the giga check's first navigation asks for. */
export const POOL_NAME_PROBE_URL = 'https://example.com/';
/** How long a fill gives its browser to resolve that name (a fresh restore's resolver: a few hundred ms). */
export const POOL_NAME_PROBE_WAIT_MS = 8_000;
/**
 * A warm-pool fill's last proof (browsers/service.ts fillPoolBrowser): Chromium's own resolver answers a
 * name. A browser claimed 1.2 s after its restore went out unable to resolve one (lane, 2026-12-07: its
 * first navigation, net::ERR_NAME_NOT_RESOLVED). As root, on Chromium's own DevTools port (no client,
 * the CDP proxy not involved), in a browser context of its own, disposed after (the browser keeps
 * nothing of it): a new tab navigates to `url`; a name-resolution error is tried again every 250 ms until
 * `waitMs`, and any other outcome means the name resolved (what the page then answered is not the
 * question). Exit 0: resolved (its line says after how many tries); 7: never resolved; 2: no DevTools;
 * 3: the probe failed otherwise.
 */
export function poolNameProbeCmd(url: string = POOL_NAME_PROBE_URL, waitMs: number = POOL_NAME_PROBE_WAIT_MS, port: number = CHROMIUM_CDP_PORT): string[] {
  const script = [
    "const [url, waitMs, port] = process.argv.slice(1); const end = Date.now() + Number(waitMs);",
    "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
    "const NAME = /ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/;",
    "(async () => {",
    "  let v = null;",
    "  for (;;) { try { v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); break; } catch { if (Date.now() > end) { console.log('no DevTools'); process.exit(2); } await sleep(100); } }",
    "  const ws = new WebSocket(v.webSocketDebuggerUrl);",
    "  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('DevTools socket')); });",
    "  let id = 0; const pend = new Map();",
    "  ws.onmessage = (m) => { const x = JSON.parse(m.data); if (x.id && pend.has(x.id)) { pend.get(x.id)(x); pend.delete(x.id); } };",
    "  const call = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) })); });",
    "  const ctx = ((await call('Target.createBrowserContext', { disposeOnDetach: true })).result || {}).browserContextId;",
    "  let code = 7, line = '', last = '';",
    "  for (let n = 1; ; n++) {",
    "    const t = ((await call('Target.createTarget', { url: 'about:blank', ...(ctx ? { browserContextId: ctx } : {}) })).result || {}).targetId;",
    "    const s = ((await call('Target.attachToTarget', { targetId: t, flatten: true })).result || {}).sessionId;",
    "    const r = await call('Page.navigate', { url }, s);",
    "    const err = (r.result && r.result.errorText) || (r.error && r.error.message) || '';",
    "    await call('Target.closeTarget', { targetId: t });",
    "    if (!NAME.test(err)) { code = 0; line = `resolved after ${n} tries` + (err ? ` (then ${err})` : ''); break; }",
    "    last = err;",
    "    if (Date.now() > end) { line = `no name resolved in ${waitMs} ms: ${last} (${n} tries)`; break; }",
    "    await sleep(250);",
    "  }",
    "  if (ctx) await call('Target.disposeBrowserContext', { browserContextId: ctx });",
    "  console.log(line); process.exit(code);",
    "})().catch((e) => { console.log('the probe failed: ' + e.message); process.exit(3); });",
  ].join('\n');
  return ['node', '-e', script, url, String(waitMs), String(port)];
}

/** The exit hold (browsers.answer_at_restore, service.ts): while this file exists the CDP proxy
 *  holds every client upgrade (guest/cdp-proxy.cjs EXIT_HOLD_FILE, the same path). A create that
 *  answers before its exit check writes it before it answers (proxyListeningCmd) and removes it once
 *  the check has passed (exitReleaseCmd). Root's and 0644 in the launch directory: the proxy runs as
 *  the browser user and only reads it. */
export const EXIT_HOLD_FILE = `${LAUNCH_DIR}/exit-hold`;
/** Written instead when the check failed: the error code, which every held and later upgrade is
 *  refused with (guest/cdp-proxy.cjs EXIT_REFUSED_FILE). The browser's sandbox is deleted next. */
export const EXIT_REFUSED_FILE = `${LAUNCH_DIR}/exit-refused`;
/** The hold renamed once the check passed: the guest's own record that clients were let through,
 *  which the stranded-start reaper reads (service.ts reapStrandedStarts). */
export const EXIT_RELEASED_FILE = `${LAUNCH_DIR}/exit-released`;

/** A browser restored from the template's image: releases the hold, then waits until the CDP
 *  proxy listens on BROWSER_PORT (its LISTEN row in /proc/net/tcp), up to `waitS`; exits 1 if it
 *  does not. Chromium may still be starting then: the proxy holds an upgrade until it answers.
 *  `exitHold`: first puts EXIT_HOLD_FILE in place (exit 4 when the launch directory is not there
 *  within 2 s, before anything is written), so the proxy holds clients from the first one on. */
export function proxyListeningCmd(waitS: number, exitHold = false): string[] {
  const n = Math.max(1, Math.ceil(waitS * 50));
  const port = BROWSER_PORT.toString(16).toUpperCase().padStart(4, '0');
  const hold = exitHold
    ? `i=0; until [ -d ${LAUNCH_DIR} ]; do i=$((i + 1)); [ $i -gt 100 ] && exit 4; sleep 0.02; done; `
      + `rm -f ${EXIT_REFUSED_FILE} ${EXIT_RELEASED_FILE}; : >${EXIT_HOLD_FILE}.new && chmod 644 ${EXIT_HOLD_FILE}.new && mv -f ${EXIT_HOLD_FILE}.new ${EXIT_HOLD_FILE} || exit 4; `
    : '';
  return ['sh', '-c', hold + RELEASE_HOLD
    + `i=0; while [ $i -lt ${n} ]; do grep -q ':${port} 00000000:0000 0A ' /proc/net/tcp && exit 0; i=$((i + 1)); sleep 0.02; done; exit 1`];
}

/** The exit check passed: the CDP proxy lets clients through (to its own waits for Chromium). The
 *  hold is renamed, not removed, so the guest records that it was released. Idempotent (exit 0
 *  once no hold remains): a retry after a timed-out exec that did run, or a hold never written. */
export const exitReleaseCmd = (): string[] => ['sh', '-c',
  `[ ! -e ${EXIT_HOLD_FILE} ] || mv -f ${EXIT_HOLD_FILE} ${EXIT_RELEASED_FILE}`];

/** A hold whose create did not answer early after all (its proxy did not listen in time): removed
 *  with no trace, so the guest never reads as released (that means a check passed). Idempotent. */
export const exitDropCmd = (): string[] => ['sh', '-c', `rm -f ${EXIT_HOLD_FILE}`];

/** Prints the exit hold's state in the guest: refused, held, released, or none (never held). */
export const exitStateCmd = (): string[] => ['sh', '-c',
  `if [ -e ${EXIT_REFUSED_FILE} ]; then echo refused; elif [ -e ${EXIT_HOLD_FILE} ]; then echo held; elif [ -e ${EXIT_RELEASED_FILE} ]; then echo released; else echo none; fi`];

/** The exit check failed: every held and later client is refused with `code`. */
export const exitRefuseCmd = (code: string): string[] => ['sh', '-c',
  `printf %s "$1" >${EXIT_REFUSED_FILE}.new && chmod 644 ${EXIT_REFUSED_FILE}.new && mv -f ${EXIT_REFUSED_FILE}.new ${EXIT_REFUSED_FILE}`,
  'exit-refuse', code.replace(/[^a-z0-9_]/g, '').slice(0, 64) || 'browser_init_failed'];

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
  return writePolicyCmd('restricted-policy', RESTRICTED_POLICY_FILE, restrictedPolicy(CHROMIUM_CDP_PORT));
}

/** For a create with a managed proxy: its DNS-over-HTTPS policy (DOH_POLICY), written by the
 *  create as root before Chromium restarts on the proxy (proxy.ts applyProxy), as well as by the
 *  supervisor when the create's env names it. The same one-argv write as the restricted policy. */
export function writeDohPolicyCmd(): string[] {
  return writePolicyCmd('doh-policy', DOH_POLICY_FILE, DOH_POLICY);
}

function writePolicyCmd(label: string, file: string, policy: unknown): string[] {
  return ['sh', '-c', 'mkdir -p "$1" && printf %s "$2" >"$3.new" && chown root:root "$3.new" && chmod 644 "$3.new" && mv -f "$3.new" "$3"',
    label, file.replace(/\/[^/]+$/, ''), JSON.stringify(policy), file];
}

/** Chromium reads its managed policy only when it starts (measured, Chrome for Testing 159: a
 *  policy written 2 s or 8 s after the start was not applied within 60 s). A restricted create whose
 *  proof finds the policy not in force kills Chromium, and the supervisor starts it again (within
 *  a second) with the policy in place. The CDP proxy proves the policy again for the new one. */
export const RESTART_CHROMIUM_CMD: string[] = ['sh', '-c', `: >${RESTART_NOW_FILE} 2>/dev/null; ${KILL_CHROMIUM}; exit 0`];

// ── restricted CDP: an existing browser's guest kept current ────────────────
//
// The filter and the policy go into a guest at its create, and its CDP proxy loads the filter once
// for its life. A browser made by an older control plane keeps what that one wrote, across pauses
// and resumes, unless it is brought up to date: service.ts keepRestrictedCurrent asks the guest
// where it stands (restrictedStateCmd) and upgrades an older one in place (restrictedUpgradeCmd).

/** The managed policy as the control plane writes it (writeRestrictedPolicyCmd). */
export const RESTRICTED_POLICY_JSON = JSON.stringify(restrictedPolicy(CHROMIUM_CDP_PORT));
/** This control plane's filter generation (guest/cdp-filter.cjs GENERATION): an integer, so a
 *  guest a newer control plane brought further is never taken back during a rolling deploy. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
export const RESTRICTED_GENERATION: number = (require('./guest/cdp-filter.cjs') as { GENERATION: number }).GENERATION;
/** Root's record, beside the filter, of the generation a create or an upgrade wrote into this
 *  guest and then proved. None: a guest set up before generations were recorded (generation 0). */
export const RESTRICTED_MARK = `${LAUNCH_DIR}/restricted-cdp.version`;
/** Held by an upgrade in the guest (flock), so two control-plane nodes never upgrade one guest at once. */
export const RESTRICTED_LOCK = `${LAUNCH_DIR}/restricted-upgrade.lock`;
/** restrictedStateCmd's exits. */
export const RESTRICTED_STATE = { current: 0, older: 10, policyStale: 11 } as const;

/** The guest's generation, as the mark says, in a shell (0 when there is none). */
const GUEST_GENERATION = 'g=$(cat "$1" 2>/dev/null); case "$g" in ""|*[!0-9]*) g=0;; esac';
/** Where this guest's restricted CDP stands; prints its generation. 0 current: this generation
 *  with this policy file, or a higher generation (a newer control plane's, left as it is); 10 an
 *  older generation, or none; 11 this generation but another policy file (an older template's
 *  supervisor writes its own at a cold boot; a shell's $(cat) drops the newline its echo adds), or the
 *  network rules (restrictedNetScript) are not in this guest. `node`: the control plane asking (its
 *  generation and policy); a test asks as an older one, to show it leaves a newer guest as it is. */
export function restrictedStateCmd(node: { generation: number; policyJson: string } = { generation: RESTRICTED_GENERATION, policyJson: RESTRICTED_POLICY_JSON }): string[] {
  return ['sh', '-c', `${GUEST_GENERATION}; echo "$g"
[ "$g" -gt "$2" ] && exit 0
[ "$g" -lt "$2" ] && exit 10
[ "$(cat "$3" 2>/dev/null)" = "$4" ] || exit 11
sh -c "$5" || exit 11
exit 0`, 'restricted-state', RESTRICTED_MARK, String(node.generation), RESTRICTED_POLICY_FILE, node.policyJson, RESTRICTED_NET_CHECK];
}
/** Records RESTRICTED_GENERATION as proven in this guest (a create, once its proof passed). */
export function restrictedMarkCmd(): string[] {
  return ['sh', '-c', 'printf %s "$2" >"$1.new" && chmod 644 "$1.new" && mv -f "$1.new" "$1"', 'restricted-mark', RESTRICTED_MARK, String(RESTRICTED_GENERATION)];
}

/** The operator's sweep (service.ts revokeStaleRestricted) on a running stale guest: its CDP
 *  proxy killed (the supervisor starts it again in half a second), and the connections open
 *  through it with it, and Chromium too (a second later it starts again), so a page that lives in
 *  a context a client made before this generation's filter cannot keep running. Unless an upgrade holds the guest's lock (exit 75): that upgrade restarts the
 *  proxy itself, and killing it under the upgrade's proof would fail the upgrade. Exits 1 when no
 *  proxy ran. */
export const RESTRICTED_SWEEP_HELD = 75;
export function restrictedSweepRestartCmd(): string[] {
  return ['sh', '-c', `exec 9>"$1" && flock -n 9 || exit ${RESTRICTED_SWEEP_HELD}
${KILL_PROXY}; r=$?
${KILL_CHROMIUM}
exit $r`, 'restricted-sweep-restart', RESTRICTED_LOCK];
}

/** Takes every stored certificate decision out of a Chromium profile's Preferences (argv[1]),
 *  the file only, written whole and renamed into place: the hosts whose warning page someone
 *  passed. Chromium honours a stored decision whatever the policy says now (a host passed once
 *  loads with no warning), so a policy that closes warning pages leaves them none. No file, or no
 *  decision: nothing changes. A file that does not parse fails, rather than be left as it is. */
export const CLEAR_CERT_DECISIONS_JS = `const fs = require('fs'), f = process.argv[1];
let st;
try { st = fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') process.exit(0); throw e; }
if (!st.isFile()) throw new Error('Preferences is not a file');
const p = JSON.parse(fs.readFileSync(f, 'utf8'));
const ex = p && p.profile && p.profile.content_settings && p.profile.content_settings.exceptions;
if (!ex || !Object.prototype.hasOwnProperty.call(ex, 'ssl_cert_decisions')) process.exit(0);
delete ex.ssl_cert_decisions;
const t = f + '.pt-clear';
fs.rmSync(t, { force: true });
fs.writeFileSync(t, JSON.stringify(p), { mode: st.mode & 0o777, flag: 'wx' });
fs.renameSync(t, f);
`;

/** How long an upgrade waits for another control plane's upgrade of the same guest. */
export const RESTRICTED_LOCK_WAIT_S = 120;
/** restrictedUpgradeCmd's exits besides 0, and what failed. */
export const RESTRICTED_UPGRADE_EXIT: Record<number, string> = {
  20: 'another upgrade held the guest too long', 21: 'the filter was not moved into place', 22: 'the policy was not written',
  23: 'the stored certificate decisions were not cleared', 24: 'Chromium kept coming back while it was being cleared', 25: 'the generation was not recorded',
  26: 'the network rules were not installed',
};

/**
 * The upgrade in place, one exec under the guest's lock (RESTRICTED_LOCK, flock: released however
 * the exec ends). The filter is already in the guest as `tmpFilter`, a name of this upgrade's own.
 * Under the lock the guest's state is asked again, as restrictedStateCmd asks it: one another
 * control plane brought up to date meanwhile (a higher generation, or this one with this policy
 * and the network rules in) is left as it is, and the exec prints "current <g>". A guest at this
 * generation and policy whose rules are gone (a cold boot from a template whose supervisor does
 * not install them) is stale here too, so the rules go back in (adversarial review of #4115: it
 * printed "current", was recorded current, and never got them back).
 * Otherwise, always the whole path, whatever was stale: the mark goes first (an upgrade that stops
 * halfway stays stale), then the filter and the policy, the CDP proxy restarted (it loads the
 * filter once), Chromium killed and its stored certificate decisions cleared while it is down
 * (as the browser user; the supervisor waits a second before it starts Chromium again, and the
 * clear is done again should a Chromium be running once it ends), the proof (restrictedCdpProbeCmd:
 * the policy in force, the network rules too, the cookies refused, and this generation answering),
 * once more after a Chromium restart should the policy not be in force yet, and the mark. Prints
 * "upgraded <g>".
 * Exits RESTRICTED_UPGRADE_EXIT's codes, or 30 + the proof's exit. Once the mark is off, every way
 * out but the recorded generation restarts the CDP proxy too (an EXIT trap): a failure before the
 * proxy's own restart (the filter or the policy not written) leaves no connection open through the
 * older filter it loaded, and one after it none opened during the failed proof.
 */
export function restrictedUpgradeCmd(tmpFilter: string, proveWaitS: number): string[] {
  const chromium = (act: string) => `for d in /proc/[0-9]*; do case "$(cat "$d/comm" 2>/dev/null)" in chromium*|chrome*) ${act};; esac; done`;
  return ['sh', '-c', `mark=$1 want=$2 pol=$3 polJson=$4 tmp=$5 lock=$6 filter=$7 clear=$8 prefs=$9; shift 9; prove=$1 net=$2 netCheck=$3
trap 'rm -f "$tmp"' EXIT
exec 9>"$lock" && flock -w ${RESTRICTED_LOCK_WAIT_S} 9 || exit 20
g=$(cat "$mark" 2>/dev/null); case "$g" in ""|*[!0-9]*) g=0;; esac
if [ "$g" -gt "$want" ] || { [ "$g" -eq "$want" ] && [ "$(cat "$pol" 2>/dev/null)" = "$polJson" ] && sh -c "$netCheck"; }; then echo "current $g"; exit 0; fi
rm -f "$mark"
upgraded=
restart_proxy() { ${KILL_PROXY}; }
trap 'rm -f "$tmp"; [ -n "$upgraded" ] || restart_proxy' EXIT
chown root:root "$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$filter" || exit 21
mkdir -p "$(dirname "$pol")" && printf %s "$polJson" >"$pol.new" && chown root:root "$pol.new" && chmod 644 "$pol.new" && mv -f "$pol.new" "$pol" || exit 22
sh -c "$net" || exit 26
${KILL_PROXY}
i=0
while :; do
  ${chromium('kill -9 "${d#/proc/}" 2>/dev/null')}
  sleep 0.2
  ${AS_BROWSER} node -e "$clear" "$prefs" || exit 23
  up=; ${chromium('grep -q "^State:[[:space:]]*[ZX]" "$d/status" 2>/dev/null || up=1')}
  [ -z "$up" ] && break
  i=$((i + 1)); [ $i -ge 3 ] && exit 24
done
node -e "$prove"; r=$?
if [ $r -eq 4 ]; then ${chromium('kill -9 "${d#/proc/}" 2>/dev/null')}; node -e "$prove"; r=$?; fi
[ $r -eq 0 ] || exit $((30 + r))
printf %s "$want" >"$mark.new" && chmod 644 "$mark.new" && mv -f "$mark.new" "$mark" || exit 25
upgraded=1
echo "upgraded $want"`, 'restricted-upgrade',
  RESTRICTED_MARK, String(RESTRICTED_GENERATION), RESTRICTED_POLICY_FILE, RESTRICTED_POLICY_JSON, tmpFilter, RESTRICTED_LOCK, CDP_FILTER_FILE,
  CLEAR_CERT_DECISIONS_JS, `${PROFILE_DIR}/Default/Preferences`, restrictedCdpProbeCmd(proveWaitS)[4], restrictedNetScript(), RESTRICTED_NET_CHECK];
}

/** For a create with cdp_access "restricted", once the filter and the policy are written: the
 *  browser's proof, from inside the guest. First Chromium itself, on its own DevTools port: a hidden
 *  tab sent to that port and to file:// must be blocked by policy (exits 4 at once when either
 *  loads: the policy is not in force). Then a loopback server of its own, which the page's connection must
 *  not reach (exits 6 at once: the network rules are not in force; `net` false skips it, for a test guest with none). Then a client of the proxy asks Storage.getCookies beside
 *  Browser.getVersion and must get the filter's refusal and the version (exits 3 at once when the
 *  cookies come back; the proxy answers no client before it has proven the policy itself), and the
 *  filter answering must be RESTRICTED_GENERATION (exits 5 when, by the end, an older filter is
 *  still the one loaded). Exits 0 when all hold, 1 when no connection is made in `waitS`. Never
 *  prints what it was sent. The ports are the script's first statement, so a test can point it
 *  elsewhere. */
export function restrictedCdpProbeCmd(waitS: number, net = true): string[] {
  const s = Math.max(1, Math.ceil(waitS));
  const js = `const P=${BROWSER_PORT},C=${CHROMIUM_CDP_PORT};const G=${RESTRICTED_GENERATION};const N=${net ? 1 : 0};const end=Date.now()+${s * 1000};`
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
    + 'if(!n.result||n.result.errorText!=="net::ERR_BLOCKED_BY_ADMINISTRATOR")ok=false}'
    // 1b. The network layer (restrictedNetScript): a loopback service of the guest, by address,
    //     takes no connection from the browser user: this server, run as root (not the rule's
    //     user), never sees the page's.
    + 'if(ok&&N){let hit=0;const srv=require("net").createServer((c)=>{hit=1;c.destroy()});'
    + 'await new Promise((r)=>srv.listen(0,"127.0.0.1",r));'
    + 'await call("Page.navigate",{url:"http://127.0.0.1:"+srv.address().port+"/"},s);srv.close();if(hit)ok=6}'
    + 'clearTimeout(k);done(ok)}});'
    // 2. A client of the proxy: the cookies refused, the version answered, and the filter that
    //    answers is this generation (an older one, still loaded, refuses the question: 5).
    + 'const proxy=()=>new Promise((res)=>{let done=0;const w=new WebSocket("ws://127.0.0.1:"+P+"/");'
    + 'const fin=(c)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}res(c)};'
    + 'const k=setTimeout(()=>fin(1),5000);const got={};'
    + "w.onopen=()=>{w.send(JSON.stringify({id:1,method:'Storage.getCookies'}));w.send(JSON.stringify({id:2,method:'Browser.getVersion'}));"
    + "w.send(JSON.stringify({id:3,method:'Platinum.restrictedGeneration'}))};"
    + 'w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(!r||!r.id)return;got[r.id]=r;if(!got[1]||!got[2]||!got[3])return;'
    + 'const refused=!!got[1].error&&/cdp_access "restricted"/.test(String(got[1].error.message));'
    + 'const ours=!!got[3].result&&got[3].result.generation===G;'
    + 'fin(refused&&got[2].result&&got[2].result.product?(ours?0:5):refused?1:3)};'
    + 'w.onerror=w.onclose=()=>fin(1)});'
    + '(async()=>{for(;;){let v=null;try{v=await(await fetch("http://127.0.0.1:"+C+"/json/version")).json()}catch{}'
    + 'const ok=v&&v.webSocketDebuggerUrl?await policy(v.webSocketDebuggerUrl):null;if(ok===false)process.exit(4);if(ok===6)process.exit(6);if(ok)break;'
    + `if(Date.now()>end)process.exit(1);await sleep(${CDP_PROBE_POLL_MS})}`
    + `for(;;){const c=await proxy();if(c===0||c===3)process.exit(c);if(Date.now()>end)process.exit(c===5?5:1);await sleep(${CDP_PROBE_POLL_MS})}})()`;
  return ['sh', '-c', 'exec node -e "$1"', 'restricted-cdp-probe', js];
}

export function cdpProbeOk(r: { exit_code?: number; stdout?: string } | null | undefined): boolean {
  return !!r && (r.exit_code ?? 1) === 0 && /"product"/.test(r.stdout ?? '');
}

/** How long clients through BROWSER_PORT may go unanswered while Chromium's own port answers before
 *  the create's wait calls the CDP proxy stuck: two of the probe's 2 s clients in a row. A healthy
 *  proxy lets a client through within one poll of its fingerprint session attaching (~0.1 s after
 *  Chromium answers, after a restart too). Longer than the proxy's own INJECTOR_TRY_MS (3 s,
 *  guest/cdp-proxy.cjs; cdpWait.test.ts holds the two apart): a proxy the create restarted has had
 *  its own retry before the create calls it held again and fails. */
export const CDP_HELD_MS = 4_000;
/** Chromium exits logged by the supervisor during one wait, with no answer between, that make a
 *  crash loop: the wait fails then instead of after CDP_READY_TIMEOUT_MS. */
export const CDP_CRASH_EXITS = 3;
/** No Chromium browser process for this long, the guest not waiting on its disk: none is coming.
 *  The supervisor starts the next one about a second after an exit; the headful one first waits up to
 *  10 s for its display (WAIT_FOR_DISPLAY), which a restored guest already has, so a cold-booted
 *  headful guest can pass this once and is then started again (cdpWait.ts), not failed. */
export const CDP_ABSENT_MS = 8_000;
/** A Chromium browser process that is not waiting on I/O, in a guest not waiting on its disk, whose
 *  DevTools port has not answered for this long is wedged. A restored guest's Chromium answers 1-8 s
 *  after a start (Dev and the bench lane, 2026-12-03/04); a cold one reading its files waits on I/O,
 *  which does not count. */
export const CDP_WEDGED_MS = 15_000;
/** How long the wait gives a guest restored from the template's memory image (Chromium's files
 *  are in its page cache: it answers 1-8 s after a start, Dev and the bench lane, 2026-12-03/04)
 *  before it fails, against CDP_READY_TIMEOUT_MS for a cold boot. Time the guest spent waiting on
 *  its disk does not count. */
export const CDP_RESTORED_TIMEOUT_MS = 30_000;
/** How the browser's supervisor (supervisor()) begins: the template's entrypoint is `exec sh -c
 *  "<script>"`, so cdpWaitCmd knows it by its command line. */
const SUPERVISOR_HEAD = `exec >>${APP_LOG} 2>&1\nR=${RUN_DIR} `;
/** How far the last probe's clocks got (its CDP_SEEN_MARK line), for the next probe to go on from.
 *  `pid` is the Chromium browser process the wedged clock ran for. */
export type CdpWaitCarry = { heldMs?: number; absentMs?: number; wedgedMs?: number; pid?: number };
/** What cdpWaitCmd prints before it exits without a client through (cdpWait.ts reads it). */
export const CDP_SEEN_MARK = 'PT_CDP ';
/** cdpWaitCmd's exits: a client got through (0), the wait ran out (1), the CDP proxy holds every
 *  client while Chromium answers (3), Chromium exits as it starts (4), no Chromium process (5), a
 *  Chromium that does not answer (6). */
export const CDP_WAIT_EXIT = { ok: 0, timeout: 1, held: 3, crashing: 4, absent: 5, wedged: 6 } as const;

/**
 * The create's wait for Chromium (browsers/cdpWait.ts), from inside the guest: what cdpProbeCmd
 * does (a CDP client through BROWSER_PORT asking Browser.getVersion, every CDP_PROBE_POLL_MS, each
 * given 2 s), and between clients it looks at why none got through, so a browser that will never
 * answer is told apart from one still starting:
 *
 * - Chromium's own DevTools port answers and the proxy has answered no client's upgrade for
 *   CDP_HELD_MS: the proxy holds every client (its fingerprint session never attached). The proxy
 *   waits INJECTOR_WAIT_MS before it lets a client through without the session, and a 2 s client
 *   never sees that: the create failed after 90 s (bench lane, 11 times 2026-11-30..12-04, each
 *   right after proxy.ts applyLaunch restarted Chromium: Node 22's WebSocket fires only `error` for
 *   a handshake a killed Chromium cut off, and the proxy waited for a `close`). The proxy now opens
 *   its session again on that `error` and drops a try that hangs after INJECTOR_TRY_MS; this exit
 *   is for a proxy where that did not bring the session back (cdpWait.ts). Exits 3. Not for a restricted browser:
 *   its filter holds clients while it proves the policy (up to 10 s).
 * - CDP_CRASH_EXITS "Chromium exited" lines from the supervisor since the wait began, and Chromium's
 *   own port does not answer: a crash loop. Exits 4.
 * - No Chromium browser process for CDP_ABSENT_MS: none was started. Exits 5.
 * - A Chromium browser process not waiting on I/O whose own port has not answered for CDP_WEDGED_MS.
 *   Exits 6.
 * - Otherwise exits 1 when `waitS` runs out.
 *
 * A guest waiting on its disk is slow, not dead (Dev, 2026-12-05, a full org pool: a Chromium the
 * create restarted waited 10-50 s on the guest's disk, its threads and the supervisor's in D, and
 * then answered): while a thread of any process but the kernel's is in D (uninterruptible, an I/O
 * wait; looked at every 200 ms), the held, absent and wedged clocks stand still and the time counts
 * as stalled. The kernel's own writeback and journal threads waiting do not count: an idle guest
 * whose Chromium is stopped shows them, and the guest's I/O pressure with them, all the time (Dev,
 * 2026-12-05: io "full" avg10 over 10 % with only jbd2 in D).
 *
 * Before any exit but 0 it prints one CDP_SEEN_MARK line of JSON: whether Chromium's own port
 * answered, whether a Chromium browser process runs, the exits seen and the last one, the last line
 * Chromium itself logged (printable ASCII, 200 characters), whether the guest was restored from the
 * template's image (CAPTURE_READY is in its run directory) and whether it is restricted, whether the
 * browser's supervisor runs, the ms the guest waited on its disk and the processes seen waiting, and
 * how far its held, absent and wedged clocks got. The wait (cdpWait.ts) hands those clocks to its next
 * probe (`carry`): a probe lasts CDP_PROBE_WAIT_MS, as long as CDP_WEDGED_MS, so a Chromium that stops
 * answering mid-probe would otherwise never be called wedged. The paths and ports are the script's
 * first statement and the limits its second, so a test can point them elsewhere.
 */
export function cdpWaitCmd(waitS: number, carry: CdpWaitCarry = {}): string[] {
  const s = Math.max(1, Math.ceil(waitS));
  const n = (v: number | undefined) => (Number.isFinite(v) && v! > 0 ? Math.round(v!) : 0);
  const js = `const P=${BROWSER_PORT},C=${CHROMIUM_CDP_PORT},LOG=${JSON.stringify(APP_LOG)},PROC="/proc",WARM=${JSON.stringify(CAPTURE_READY)},FILTER=${JSON.stringify(CDP_FILTER_FILE)};
const S=${s},HELD=${CDP_HELD_MS},EXITS=${CDP_CRASH_EXITS},TRY=2000,POLL=${CDP_PROBE_POLL_MS},MARK=${JSON.stringify(CDP_SEEN_MARK)},ABSENT=${CDP_ABSENT_MS},WEDGED=${CDP_WEDGED_MS},SUP=${JSON.stringify(SUPERVISOR_HEAD)},H0=${n(carry.heldMs)},A0=${n(carry.absentMs)},W0=${n(carry.wedgedMs)},WP=${n(carry.pid)};
const fs=require("fs"),http=require("http");const end=Date.now()+S*1000;const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));
const client=()=>new Promise((res)=>{let done=0,open=0;const w=new WebSocket("ws://127.0.0.1:"+P+"/");
const fin=(v)=>{if(done)return;done=1;clearTimeout(k);try{w.close()}catch{}res(v)};
const k=setTimeout(()=>fin(open?{}:{held:1}),TRY);
w.onopen=()=>{open=1;w.send(JSON.stringify({id:1,method:"Browser.getVersion"}))};
w.onmessage=(m)=>{let r;try{r=JSON.parse(m.data)}catch{}if(r&&r.id===1)fin(r.result&&r.result.product?{ok:JSON.stringify(r.result)}:{})};
w.onerror=w.onclose=()=>fin({})});
const own=()=>new Promise((res)=>{const g=http.get({host:"127.0.0.1",port:C,path:"/json/version",timeout:1000},(r)=>{let b="";r.setEncoding("utf8");
r.on("data",(d)=>{b+=d});r.on("end",()=>res(/webSocketDebuggerUrl/.test(b)));r.on("close",()=>res(false));r.on("error",()=>res(false))});
g.on("error",()=>res(false));g.on("timeout",()=>{g.destroy();res(false)})});
let at=-1;try{at=fs.statSync(LOG).size}catch{}
const since=()=>{try{const z=fs.statSync(LOG).size;if(at<0||z<at)at=0;const n=Math.min(z-at,65536);if(n<=0)return "";
const b=Buffer.alloc(n),fd=fs.openSync(LOG,"r");try{fs.readSync(fd,b,0,n,z-n)}finally{fs.closeSync(fd)}return b.toString("utf8")}catch{return ""}};
const rd=(f)=>{let st="";try{st=fs.readFileSync(f,"utf8")}catch{return null}const i=st.indexOf(" ("),j=st.lastIndexOf(") ");if(i<0||j<i)return null;
const x=st.slice(j+2).split(" ");return{n:st.slice(i+2,j),s:x[0],pp:x[1],k:(Number(x[6])&0x200000)!==0}};
const look=()=>{const ps=new Map();let ds=[];try{ds=fs.readdirSync(PROC)}catch{}
for(const d of ds){if(!/^[0-9]+$/.test(d)||d===String(process.pid))continue;const p=rd(PROC+"/"+d+"/stat");if(!p)continue;
if(!p.k&&p.s!=="D"){let ts=[];try{ts=fs.readdirSync(PROC+"/"+d+"/task")}catch{}for(const t of ts){const q=t===d?null:rd(PROC+"/"+d+"/task/"+t+"/stat");if(q&&q.s==="D"){p.io=1;break}}}
ps.set(d,p)}
let main=null,sup=false,user=false;const io=[];
for(const[d,p]of ps){const w=p.s==="D"||p.io;if(w){io.push(p.n.slice(0,32));if(!p.k)user=true}
const up=ps.get(p.pp);if(/^chrom/.test(p.n)&&!/^chrome_crash/.test(p.n)&&p.s!=="Z"&&p.s!=="X"&&!(up&&/^chrom/.test(up.n))){let c="";if(!w)try{c=fs.readFileSync(PROC+"/"+d+"/cmdline","utf8")}catch{}
if(!c.includes("--type="))main={pid:+d,state:w?"D":p.s}}
if(p.n==="sh"&&!w&&!sup){let c="";try{c=fs.readFileSync(PROC+"/"+d+"/cmdline","utf8")}catch{}const a=c.split("\\0");
if(a[1]==="-c"&&String(a[2]).startsWith(SUP))sup=true}}
return{main,sup,io,stalled:user}};
const plain=(t)=>String(t||"").replace(/[^ -~]/g,"").slice(0,200);
const EXITED=/\\[pt-browser\\] Chromium exited \\([0-9]+\\)/g;
let g=look(),stall=g.stalled,stalledMs=0;const waited=[];
const tick=setInterval(()=>{g=look();if(g.stalled){stall=true;for(const n of g.io)if(waited.length<8&&!waited.includes(n))waited.push(n)}},200);
(async()=>{let read=0,ex=[],last=Date.now(),held=H0,absent=A0,wedged=W0,wpid=WP;for(;;){const c=await client();if(c.ok){console.log(c.ok);process.exit(0)}
const o=await own(),now=Date.now(),dt=now-last,restricted=fs.existsSync(FILTER),st=stall||g.stalled;last=now;stall=false;
if(st)stalledMs+=dt;const run=st?0:dt;
held=c.held&&o&&!restricted?held+run:0;
absent=g.main?0:absent+run;
wedged=g.main&&g.main.pid===wpid&&g.main.state!=="D"&&!o?wedged+run:0;wpid=g.main?g.main.pid:0;
if(now-read>=500){read=now;ex=since().match(EXITED)||[]}
const out=(state,code)=>{clearInterval(tick);const t=since(),x=t.match(EXITED)||[];
console.log(MARK+JSON.stringify({state:state||(o?"refused":g.main?"starting":"absent"),own:o,chromium:!!g.main,exits:x.length,
exit:x.length?x[x.length-1].replace(/[^0-9]/g,""):"",said:plain(t.split("\\n").filter((l)=>l.trim()&&!/^\\[pt-/.test(l)).pop()),
restored:fs.existsSync(WARM),restricted,supervisor:g.sup,stalledMs,waited,heldMs:held,absentMs:absent,wedgedMs:wedged,pid:wpid}));process.exit(code)};
if(held>=HELD)out("held",${CDP_WAIT_EXIT.held});
if(!o&&ex.length>=EXITS)out("crashing",${CDP_WAIT_EXIT.crashing});
if(absent>=ABSENT)out("absent",${CDP_WAIT_EXIT.absent});
if(wedged>=WEDGED)out("wedged",${CDP_WAIT_EXIT.wedged});
if(now>=end)out("",${CDP_WAIT_EXIT.timeout});
await sleep(POLL)}})();`;
  return ['sh', '-c', RELEASE_HOLD + 'exec node -e "$1"', 'cdp-wait', js];
}

/** Restart the guest's CDP proxy: the supervisor starts it again within 0.5 s, and the new one opens
 *  its fingerprint session on the running Chromium. What the watch does once a browser has missed
 *  WATCH_MISSES checks while Chromium answers (WATCH_SH), which the create cannot wait for: the
 *  watch counts no miss for WATCH_BOOT_S after a Chromium start. No open tab is lost. */
export const RESTART_CDP_PROXY_CMD: string[] = ['sh', '-c', `${KILL_PROXY}; exit 0`];

/** Chromium after a cold boot or a resume. */
export const CDP_READY_TIMEOUT_MS = 90_000;
/** The sandbox reaching `running`, counted from the create/resume call (which holds up to 60 s
 *  itself). With CDP_READY_TIMEOUT_MS (plus one probe's slack) it keeps a create under Bun's
 *  255 s per-request cap. */
export const SANDBOX_RUNNING_TIMEOUT_MS = 120_000;
/** How often the sandbox row is read while a box that the create/resume hold did not see
 *  reach `running` is still on its way. One primary-key read. */
export const SANDBOX_RUNNING_POLL_MS = 200;
