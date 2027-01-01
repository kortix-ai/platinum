// The CDP proxy on the browser's one exposed port (image.ts BROWSER_PORT), run by node from the
// image as the browser user. Six jobs:
//
// 1. Clients. Chromium's DevTools server stays on 127.0.0.1 and accepts a WebSocket only at
//    /devtools/browser/<id>, with a Host of an IP or localhost; a client's URL is the edge's host
//    with any path. Each upgrade is answered by opening that path on Chromium (its id read from
//    Chromium's own /json/version) and relaying the two sockets frame by frame (part 4), so a
//    message of any size passes and every client library works as it would against Chromium
//    itself. Only the WebSocket headers go on, without Sec-WebSocket-Extensions (frames stay
//    uncompressed); Origin is dropped, so Chromium needs no --remote-allow-origins and its own
//    port refuses every page in the browser.
//
//    An upgrade that carries an Origin from inside the guest is refused: that is a page in this
//    very browser (on 127.0.0.1 or the guest's own address) reaching for its controls. Clients
//    without a browser send none, and the edge's connection comes from the host, so the
//    dashboard's live view (which does send one) is let through. Anything that is not an upgrade
//    answers 404, and an upgrade that is not a WebSocket handshake answers 400: this is the only
//    listener reachable from outside the guest.
//
// 2. The fingerprint (PT_BROWSER_FP, browsers/fingerprint.ts). The proxy holds a CDP session of
//    its own on the browser, auto-attached to every target with the target paused before its
//    first script (waitForDebuggerOnStart). Each page, frame and worker gets the fingerprint's
//    overrides and the init script (stealth.cjs) from that session before it runs, then is let go.
//    A hold is not always shared (CfT 159): a tab opened apart from its opener waits for every
//    session that holds it, the client's too, but a window a page opens with its opener runs on
//    the FIRST release of any of them, so there ours come first only when they reach it before a
//    client's release does. A window a saved login's page opens (a page with an opener, in a
//    private context: cdp-filter.cjs) is the login component's to let go (browsers/
//    credentialGuest.ts), once it refuses its every request: this session detaches from it
//    unprepared (it never gets a document) and without releasing it, as the filter does for a
//    client.
//    The session never enables the Runtime domain, so it adds nothing a page can see.
//
//    Two gaps in that hold, both seen on a loaded browser (CI 2026-12-04: a Windows fingerprint's
//    page without navigator.share). Chromium lets a held target go as soon as it reads the release,
//    while a command for the page's renderer may still be on its way: so the release is sent once
//    everything before it is answered, and a client is let in once the pages already there are
//    prepared. And a page created with a URL (Target.createTarget's url, in any browser context)
//    starts its navigation before any session holds it: 21 such pages in 200 on two loaded cores
//    ran their first document without the script. So a client's createTarget with a URL waits
//    while the session pauses document requests at the browser (Fetch, request stage), and the
//    page's request goes on once the page is prepared (a page's own frames go at once); the pause
//    ends then, or after PREPARE_WAIT_MS twice over. The page keeps its one history entry.
//
//    A tab opened apart from its opener (window.open with noopener, a target=_blank link) has no
//    renderer until its navigation runs, and the hold keeps that from running: waiting for its
//    answers held each such tab the whole PREPARE_WAIT_MS. It is let go in the same batch, as
//    before (what is sent reaches its renderer before its first document: 0 of 400 such first
//    documents without the script on loaded cores, 0 of 40 with the script 300 ms late).
//
//    A new tab's first request (a page made with a URL, a tab apart) leaves before the override
//    reaches it, with Chromium's own build's client hints: Linux, and no "Google Chrome" brand,
//    under a Windows user agent. So such a tab's document requests are paused too (a tab apart's
//    from its attach, before it is let go, until its first request, its first commit or after
//    PREPARE_WAIT_MS twice), and that first request goes on with the fingerprint's hints, in the
//    order Chrome sends its headers (admit, hinted): a tab apart's at once, as it has nothing to
//    wait for. Any other request paused meanwhile goes on as it came: a client's own override of a
//    tab's hints is the client's.
//
//    Every other first document is held by the target's own hold (a client's navigation,
//    window.open with its opener, a new browser context), and a pause always on would send every
//    page's every document request through this process, a loaded guest's slowest part. A wait
//    that runs out (PREPARE_WAIT_MS) is logged ("warn:"). Not held: a page created with a URL
//    through a browser with console_events, relayed byte for byte (part 4); a document with no
//    request of its own (a data: URL, one a service worker answers).
//
//    A client upgrade waits (up to INJECTOR_WAIT_MS) for the session to be attached, so no target a
//    client opens can start before it. Should the session be down, clients still get through
//    (a browser without its fingerprint beats no browser), and it is opened again.
//
//    For a browser created with PT_BROWSER_HUMAN (HUMAN, image.ts HUMAN_ENV), the page Chromium starts
//    with gets the keyboard focus (Page.bringToFront), once per Chromium. Chromium gives a start page on
//    about:blank to its address bar, not to the page, and a client's Page.navigate does not move it:
//    every page a client loaded there read document.hasFocus() false and got no focus event, headless
//    and headful alike (Dev, 2026-12-05: 29 of 29 creates), where a person's page has the focus once
//    they have typed its address. A tab a client opens has it already.
//
// 3. Restricted CDP (cdp-filter.cjs). A browser created with cdp_access "restricted" has the
//    filter written beside its launch settings by the create (CDP_FILTER_FILE, root's in a
//    directory only root writes to), and its sandbox env names the mode. Once either is seen,
//    every later upgrade goes through the filter, for the life of this process; the filter faces
//    the client and part 4 faces Chromium. Named by the env but no filter loaded yet (the create
//    writes it once the guest runs), or a filter that does not load: every upgrade answers 503,
//    so no client gets through unfiltered.
//
// 4. The client's Runtime domain, hidden from the page (hide). With any CDP session's Runtime
//    domain on, Chromium serializes every console call's arguments for it, and a page times that:
//    20 console.debug calls of a 200k-element array took 546-603 ms with Playwright or Puppeteer
//    attached (both enable Runtime on every page, frame and worker) and 0 ms with no client, and
//    Fingerprint's and iphey's "developer tools" checks said yes. So a client's Runtime.enable on
//    a page, frame or worker never reaches Chromium: the proxy answers it, and tells the client
//    of the session's execution contexts as Chromium would have (Runtime.executionContextCreated,
//    executionContextDestroyed, executionContextsCleared), read without the Runtime domain:
//      - a named world's id is what Page.createIsolatedWorld answers (the same world for the same
//        name, so a client's own utility world is the one it gets), for each name the client gave
//        Page.addScriptToEvaluateOnNewDocument (Chromium makes those worlds in each new document);
//      - the main world's id is in the remote object id of the frame's document resolved there
//        (Runtime.evaluate "document" in one of those worlds, DOM.describeNode, DOM.resolveNode);
//      - a worker's is that of its global (Runtime.evaluate "self").
//    They are read for every frame when the client enables Runtime, and again for a frame each
//    time it commits a document (Page.frameNavigated, which Chromium sends for every document,
//    an iframe's first about:blank too); a frame's contexts end when it navigates or detaches
//    (the session's own frame: executionContextsCleared). A binding the client adds for every
//    context (Runtime.addBinding with no context id; exposeFunction's) is added to each new
//    context the proxy reports: Chromium adds them only with Runtime on. Until then, from the
//    document's start, a stand-in of the proxy's (stubFor, an init script on the client's session)
//    keeps the page's calls, and they are made through the binding once it is in place, in order.
//    Playwright's setContent waits for the console message it logs after document.open(): the
//    proxy sends that one message itself, before the call runs, with the tag it reads from the
//    parsed call: an argument's value up to Playwright 1.65, a string literal of the code from
//    1.66 (setContentTags).
//    What the client no longer gets: the page's console calls and uncaught exceptions
//    (Runtime.consoleAPICalled, exceptionThrown), which only exist with the domain on, and a
//    context's uniqueId. Playwright's and Puppeteer's page.on("pageerror") never fires, and their
//    page.on("console") hears only Chromium's own log entries (Log.entryAdded). An exposed
//    function is the stand-in, a function of page script, for the first moments of a document.
//    Navigations are followed through the client's own Page events, so a client that enables
//    Runtime without Page hears of the contexts that exist then and of no later ones. The relay
//    holds each message whole, so one over MAX_MESSAGE (from the client) or MAX_MESSAGE_DOWN (from
//    Chromium) closes the connection with 1009. Calls a page makes in the first moments of a
//    document that it leaves before the proxy has read it are lost (the binding never reached it).
//
//    A browser created with console_events (its env names it, and the create writes it beside the
//    launch settings: CONSOLE_EVENTS_FILE) is relayed as it was before part 4: byte for byte
//    without a filter, the client's Runtime.enable reaches Chromium, and the client gets console
//    messages and uncaught exceptions. Pages can then time
//    the client's console use, as above; the init script's console guard (stealth.cjs) keeps the
//    page's own Error.prepareStackTrace from running and console.table from costing more than a
//    log, which is what it can do. Nor is a page the client creates with a URL held for its init
//    script (part 2): its first document may run before it. As in every browser, a document with no
//    request of its own (a data: URL, one a service worker answers) is not held either.
//
//    The relay's own cost. Every message of a client's connection passes through this one node
//    process, beside Chromium on the same two vCPUs: one run of the third-party throughput
//    benchmark's 10-action loop (Dev, 2026-12-10, 2 vCPU) brought 348 reads from Chromium and 144
//    from the client (1.6 and 2.1 MB: two screenshots, and Playwright's own script for each new
//    document), and the relay wrote them on in 745 and 449 writes, a system call each (the client's
//    socket a packet each, setNoDelay). So what one read of either socket brings goes on in one
//    write: the destination is corked while the read is handled and a frame's header and payload go
//    together (write). The method of a client's command is read from its first keys (headMethod:
//    every client library puts it there), so the scans for the commands the relay reads or changes
//    run over a command's whole text only when it is one of them; a command whose method is not
//    there is read in full, as before. A client's payload is unmasked a 32-bit word at a time
//    (unmask). The bytes either side receives are the same.
//
// 5. A page, always. A browser with no page has nothing to show or drive: a client that closed the
//    last tab, or a Chromium that started with none, left the dashboard's live view on "no open
//    page". The proxy watches the targets (one discovery session of its own, which attaches to
//    nothing) and, once there has been no page for KEEP_PAGE_MS, opens about:blank, which commits
//    at once. A client that closes its last page and opens another within that second is never
//    fought. A page counts until Chromium destroys it: a crashed tab is still a tab. Clients and
//    connections play no part, and the keeper never closes a page.
//
// 6. Downloads (browsers/files.ts serves them). A file a page downloads lands in DL: the
//    injector session sets the default context's download behavior there, with events on, before
//    any client is let through, so no client has to (a restricted client's own choice is pinned
//    there too: cdp-filter.cjs). A client may still point its own context elsewhere (Playwright's
//    connectOverCDP sends a directory of its own machine and asks for GUID names), and every
//    session with events on hears of every download, so a finished one that is not in
//    DL under a name of its own is copied (or, from DL, renamed) there under
//    the name the site suggested, made one the API lists (dlName). Kept: at most DL_FILE_MAX bytes a
//    file, DL_TOTAL_MAX and DL_FILES_MAX in all, every running download counted: one that would
//    pass a cap is cancelled (in whichever context) and not kept when it finishes. A name already
//    taken gets " (1)", " (2)", ... before its extension. A download without progress for DL_STALL_MS
//    is cancelled and counts no more. The running ones are written to DL_RUNNING for the API to list
//    and cancel. Chromium resets the default context's behavior when a client that set one
//    disconnects, so the session sets it again once the last client has closed (never while another
//    is connected, whose own choice it would replace; meanwhile the managed policy keeps Chromium's
//    own folder DL). This runs with fingerprint: false too (the session then attaches to nothing).
// 7. A mouse's pressure, for a browser created with PT_BROWSER_HUMAN (HUMAN). A page reads PointerEvent.pressure 0.5 while a real mouse holds a button
//    down (the Pointer Events default for hardware without pressure) and 0 otherwise. Chromium
//    takes a CDP mouse event's pressure from its force, which a client almost never sends (neither
//    Playwright's nor Puppeteer's mouse does) and which defaults to 0: every click a client made
//    read pressure 0 on pointerdown, where the same click through the display read 0.5 (Dev,
//    2026-12-05, the headful display's own input against CDP's). So a client's
//    Input.dispatchMouseEvent with no force and a mouse pointer (the default) goes on with force
//    0.5: a press and a drag read 0.5, and with no button held Chromium still reads 0, as a mouse
//    does. A force the client sent, a pen's or a touch's event go on as sent. A browser created with
//    console_events is relayed as it was before part 4, byte for byte, so its clients' events too.
// 8. A live link limited to origins (origin-guard.cjs). The control plane opens such a link's
//    connection with `?pt_origins=<rules>`. Before it reaches Chromium, a session of the guard's
//    own pauses every document request in the browser, and a top-level one the rules do not allow
//    is aborted (the tab stays where it was) and the connection is told; the connection's own
//    navigation to such a URL is answered with an error. It hears its rules first, after the
//    handshake, and the control plane waits for exactly them; a guard that cannot start refuses
//    the connection (503), and one that stops closes it. Other connections' navigations leave
//    tickets, so the agent is not limited; a new tab's is bound to the tab its Target.createTarget
//    answer names, which the proxy hands the guard. The pause ends with the last limited connection.
// 9. Action speed, for a browser created with it (flags.browser_action_speed, its org's
//    browserActionSpeed: image.ts ACTION_SPEED_ENV in the env). A client's Page.captureScreenshot
//    that asks for PNG (or names no format) and does not name optimizeForSpeed gets it: Chromium
//    then encodes the PNG with its fast zlib setting. The pixels are the same, the file is larger,
//    and the capture takes about 40% less time (Dev, 2026-12-05, Chromium alone in the guest: a
//    Wikipedia viewport 251 -> 150 ms, a full page 1380 -> 857 ms). A client that names either keeps
//    what it asked for. Nothing a page can see changes. A console_events browser's own captures
//    are left as asked (it is relayed byte for byte, part 4). A restricted browser's filter passes
//    a data-only answer (a screenshot's: one base64 string) on without parsing it
//    (cdp-filter.cjs answerPassesAsIs); every other message is read as before. A live image's
//    proxy runs with the builder's env, so it reads the create's setting at the release (liveOpts).
//    And a new document's named worlds (part 4: a client's utility world, from its
//    Page.addScriptToEvaluateOnNewDocument worldName) are told to the client as soon as Chromium
//    names them, not after the main world's three reads: during a page load each read waits behind
//    the page's own work on its main thread. Playwright's waitForSelector finds the element in its
//    utility world (injecting its script there first) and only then adopts it into the main world,
//    so that work now runs while the main world is still being read, where before it waited for all
//    of it (the third-party throughput benchmark's own test on Dev, 2026-12-07, fresh browsers, 39
//    pairs on the same articles: its three waits for the heading 1409 -> 1256 ms, actions/s
//    3.22 -> 3.43). The client hears of the main world after its named worlds then. Playwright and
//    Puppeteer key a context by auxData.isDefault and its name, not by that order; chromium-bidi
//    (a BiDi client over this CDP) gives an isolated realm the default realm's origin, so a sandbox
//    realm it learns of first gets the origin '' (it logs "isolated realm created before the
//    default one"); the realm itself is found as before.
// 10. A person's window (flags.browser_fit_window; browsers/fitWindow.ts, liveRelay.ts Platinum.fitWindow).
//    While a person holds a handoff, the control plane writes a request (FIT_DIR, root's: image.ts
//    fitWindowCmd) and sends SIGUSR2; the answer is a log line naming its nonce. A fit sizes the window of
//    one tab for real (Browser.setWindowBounds, on the injector's own session: never a client's, never an
//    emulated viewport) so the page's viewport is the person's area: the frame Chromium draws around the
//    page measured on that window (its bounds less innerWidth and innerHeight, read in a world of the
//    proxy's own), the window kept between the smallest it may be and the screen's work area (and the
//    largest viewport), the area's shape kept where a size of that shape fits (fitViewport). screen.* is
//    never touched. The first fit of a window in a handoff keeps its bounds, which go back at the
//    handoff's end (a restore request, sent before the end lets the agent act) and, by this proxy alone,
//    FIT_EARLY_MS before the end the fit named (a timeout, which nothing else ends in time). A restored
//    handoff takes no fit again, so a fit that lands after the end is refused, whichever order the two
//    requests come in. A page whose viewport does not follow its window (a client's
//    Emulation.setDeviceMetricsOverride) gets its window back and the fit is refused. Requests run one at a
//    time, in the order they are read.
// 11. Reduced motion, for a browser created with it (flags.browser_reduced_motion, its org's
//    browserReducedMotion: image.ts REDUCED_MOTION_ENV in the env, or a live image's live-opts). Every
//    page and frame the injector prepares (part 2) reads prefers-reduced-motion: reduce
//    (Emulation.setEmulatedMedia on the injector's own session, before its first document), as a
//    person's does whose system has animations turned off. A page whose CSS honours it stops its
//    endless animations: Wikipedia's "pulsating dot" (an infinite transform and opacity animation)
//    made a new frame about 55 times a second in the renderer's compositor and the GPU process's
//    software renderer: an idle browser with one article open and no client kept Chromium at 14.5% of
//    a vCPU (Dev, 2026-12-10, 2 vCPU, Xeon E5-2640 v3: renderer 8.4%, GPU process 5.5%), and 2.65%
//    with it (1.4%, 0.8%); on a Xeon E3-1231 v3, 29.7% and 5.3%. Chromium keeps one value of
//    the feature per page, the last any session set, and a session that goes clears its own: so a
//    client's own value of it never reaches Chromium (its Emulation.setEmulatedMedia goes on without
//    that feature, the rest as sent). Playwright sends prefers-reduced-motion: no-preference to every
//    page it attaches to, which would have undone it, and its disconnect would then have cleared it.
//    What a page can see: matchMedia('(prefers-reduced-motion: reduce)') and the CSS media query are
//    true, as for every person who turned animations off (Windows' "Animation effects", macOS's
//    "Reduce motion"). A client on flat sessions (Playwright's, Puppeteer's) cannot set it back; one
//    that wraps commands in Target.sendMessageToTarget (a non-flat attach) passes by the relay's
//    reading, as it does part 4's. A console_events browser is
//    relayed byte for byte (part 4), so a client there sets its own; a browser created without a
//    fingerprint has no injector session on its pages, so none of it.
// 12. Fast ready, for a browser created with it (flags.browser_fast_ready, its org's browserFastReady:
//    image.ts FAST_READY_ENV in the env). A create answers once this proxy listens, while Chromium is
//    still starting, so a client's first upgrade waits here for Chromium (below). Two polls stood
//    between Chromium answering and that client: the session looked for Chromium every
//    CHROMIUM_POLL_MS (a version read, refused until Chromium listens), and a held upgrade looked
//    for the session every CHROMIUM_POLL_MS too, 50 ms each, about 50 ms together on average added
//    to every first connect. With it on, the session tries a bare connection to Chromium's port every
//    FAST_POLL_MS (refused at once while nothing listens, no request made) and reads the version
//    once one is taken, Node's WebSocket client is loaded once the port listens rather than at the
//    session's first open, and a held upgrade goes on the moment the session is ready, on the path
//    the session found. The fast polls run for FAST_WINDOW_MS after this proxy starts or after an
//    attached session closes (a Chromium restarting); a Chromium down longer is looked for at
//    CHROMIUM_POLL_MS. Chromium, its switches and what a client or a page sees are unchanged; only
//    when the first client gets in. A live image keeps its own waits (its proxy runs with the
//    builder's env).
//
// The proxy may start before Chromium answers (a browser restored from the template's image
// starts both at once, and the create hands it out once this listens: image.ts CAPTURE_HOLD).
// Until Chromium answers, the session is tried again every CHROMIUM_POLL_MS, and an upgrade waits
// for Chromium up to UPGRADE_WAIT_MS before it answers 503 (part 12 shortens both waits).
//
// A live image (browsers/liveImage.ts, image.ts LIVE_SH) holds this proxy and its Chromium already
// running: both start in the template's builder, whose env names the image's class
// (PT_BROWSER_LIVE_CLASS), and a create resumes them. Until the supervisor releases the browser
// (LIVE_RELEASED, once the create's whole env is in) the session holds every target only to let it
// go, with no fingerprint, and only clients from inside the guest get through (the builder's watch).
// The supervisor then says whether this Chromium serves the browser (LIVE_MODE "live") or is being
// replaced by one started with the browser's own switches ("restart"). Live, the session applies
// what the launch switches would have (liveApply): the fingerprint's screen and window, a first
// tab made after the restore (every page of the image is closed), and a check, in that tab, that
// Chromium follows the timezone the supervisor set (/etc/localtime). Clients wait until it is done;
// a tab that reads another zone closes Chromium, which the supervisor starts again with TZ set.
// The exit hold (browsers.answer_at_restore, browsers/service.ts): a create with a managed proxy
// may answer before its exit check. It then puts EXIT_HOLD_FILE in place before it answers, and
// every upgrade waits (before any of the waits above) until the file is gone: the check passed.
// A failed check writes EXIT_REFUSED_FILE (its error code) instead: every held and later upgrade
// answers 502 naming it. Still held after EXIT_HOLD_WAIT_MS (under the edge's 35 s idle limit):
// 504. So no client reaches a browser whose exit is unchecked, or one about to be deleted.

'use strict';
// Prestart (image.ts PROXY_PRESTART, flags.browser_proxy_prestart). A browser template's builder can
// start this proxy before its capture hold: node boots and compiles this file, then the read below
// blocks, before any env is read or any random value drawn, and the memory image is taken there. A
// create restored from the image has its hold write the create's whole PT_BROWSER_ lines to
// PT_PROXY_RELEASE_ENV and open the FIFO: this read returns, the lines are put in the env, and the
// rest of this file runs as on a cold start. A cold start of node in the restored guest, beside
// Chromium's own start on the same vCPUs, is what a create waited ~350 ms for (us-east 2026-12-11).
// Nothing above this block may read the env or draw a random value: whatever ran before the image
// was taken is the same in every browser made from it.
// Whether this proxy was released from a prestart (the timing line below has no boot of its own then).
let PRESTARTED = false;
if (process.env.PT_PROXY_PRESTART_FIFO) {
  const fs0 = require('fs');
  let envRead = true;
  // Parked: the builder's hold waits for this before it marks the builder ready to capture.
  try { fs0.writeFileSync(process.env.PT_PROXY_PRESTART_PARKED || `${process.env.PT_PROXY_PRESTART_FIFO}.parked`, ''); } catch { /* the hold gives up on the prestart */ }
  // A read that fails (the FIFO gone, an interrupted read) never runs on the builder's env: exit, and the
  // supervisor's loop starts a proxy once the create's env file is there (image.ts PROXY_PRESTART).
  try { fs0.readFileSync(process.env.PT_PROXY_PRESTART_FIFO); } catch (e) { console.error(`[cdp-proxy] prestart: the release could not be read (${e.message}); exiting`); process.exit(1); }
  // Before anything draws a random value (kernelRandom below).
  kernelRandom(fs0, require('crypto'), globalThis);
  try {
    for (const l of fs0.readFileSync(process.env.PT_PROXY_RELEASE_ENV || '', 'utf8').split('\n')) {
      const i = l.indexOf('=');
      if (i > 0 && l.startsWith('PT_BROWSER_')) process.env[l.slice(0, i)] = l.slice(i + 1);
    }
  } catch (e) { envRead = false; console.error(`[cdp-proxy] prestart: the create's env could not be read (${e.message}); starting with what the env has`); }
  delete process.env.PT_PROXY_PRESTART_FIFO;
  delete process.env.PT_PROXY_PRESTART_PARKED;
  delete process.env.PT_PROXY_RELEASE_ENV;
  // The guest's record that this browser's proxy came from the image, with a sample of its draws that
  // is used for nothing else: two browsers restored from one image must log different samples (giga
  // browsers.proxy_prestart).
  PRESTARTED = true;
  if (envRead) console.log(`[cdp-proxy] released from prestart sample=${require('crypto').randomBytes(8).toString('hex')}-${Math.random().toString(36).slice(2, 12)}`);
  else console.log('[cdp-proxy] prestart: released without the create\'s env; started with what the env has');
}
// kernelRandom:begin
/** A prestarted proxy's random draws, all from the kernel's pool, which the host reseeds at every
 *  restore (clone hygiene). Node's own generators were seeded before the image was taken, so their
 *  state is the same in every browser made from it, and a restore is not a fork (same pid): V8's
 *  Math.random state, and OpenSSL's DRBG behind node's crypto, would hand every clone the same
 *  values (the captcha solver's pointer paths, stealth.cjs's MARK, cdp-filter's proof certificate key).
 *  So every JS-level random source of this process is replaced here, at the release, before its
 *  first draw. What stays the image's: OpenSSL's draws inside a TLS handshake (only the policy
 *  proof's TLS server on 127.0.0.1, which serves a fixed page to this guest's own Chromium), V8's
 *  hash seed, and the process's address-space layout (image.ts PROXY_PRESTART says why each is
 *  acceptable). Reads are pooled 4 KiB at a time; a used byte is zeroed in the pool. */
function kernelRandom(fs0, crypto, g) {
  const read = (n) => {
    const b = Buffer.alloc(n), fd = fs0.openSync('/dev/urandom', 'r');
    try { for (let o = 0; o < n;) { const r = fs0.readSync(fd, b, o, n - o, null); if (!(r > 0)) throw new Error('/dev/urandom read nothing'); o += r; } } finally { fs0.closeSync(fd); }
    return b;
  };
  let pool = Buffer.alloc(0), at = 0;
  const bytes = (n) => {
    if (n > 1024) return read(n);
    if (at + n > pool.length) { pool = read(4096); at = 0; }
    const b = Buffer.from(pool.subarray(at, at + n));
    pool.fill(0, at, at + n); at += n;
    return b;
  };
  const fill = (v, off = 0, size) => {
    if (v instanceof ArrayBuffer) { fill(new Uint8Array(v), off, size); return v; }
    if (!ArrayBuffer.isView(v)) throw new TypeError('kernelRandom: expected a Buffer, TypedArray, DataView or ArrayBuffer');
    const u = new Uint8Array(v.buffer, v.byteOffset, v.byteLength), end = size === undefined ? u.length : off + size;
    u.set(bytes(end - off), off);
    return v;
  };
  const later = (cb, v) => { process.nextTick(cb, null, v); };
  g.Math.random = () => { const b = bytes(7); return (b.readUIntBE(0, 6) * 32 + (b[6] >>> 3)) / 9007199254740992; };
  crypto.randomBytes = (n, cb) => { const b = bytes(n); if (typeof cb !== 'function') return b; later(cb, b); };
  crypto.randomFillSync = (v, off, size) => fill(v, off || 0, size);
  crypto.randomFill = (v, a, b, c) => {
    const cb = [a, b, c].find((x) => typeof x === 'function');
    later(cb, fill(v, typeof a === 'number' ? a : 0, typeof b === 'number' ? b : undefined));
  };
  // crypto.getRandomValues is a getter that forwards to the WebCrypto object (node 22), which is also
  // globalThis.crypto: its own method replaces all three.
  const getRandomValues = (v) => fill(v);
  for (const w of new Set([crypto.webcrypto, g.crypto])) if (w && typeof w === 'object') w.getRandomValues = getRandomValues;
  const uuid = () => {
    const b = bytes(16); b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  crypto.randomUUID = uuid;
  if (crypto.webcrypto) crypto.webcrypto.randomUUID = uuid;
  // The one key generated in this process, the policy proof's (cdp-filter.cjs selfSignedCert): an EC
  // P-256 key, whose secret OpenSSL would draw inside the call. Made here from the pool instead; a value
  // outside the curve's order is drawn again. Any other key type has no caller here (a test holds the
  // guest modules to this one) and goes to OpenSSL.
  const generateKeyPairSync = crypto.generateKeyPairSync;
  crypto.generateKeyPairSync = (type, opts) => {
    if (type !== 'ec' || !opts || !['prime256v1', 'P-256'].includes(opts.namedCurve) || opts.publicKeyEncoding || opts.privateKeyEncoding) return generateKeyPairSync(type, opts);
    const ecdh = crypto.createECDH('prime256v1');
    for (;;) { try { ecdh.setPrivateKey(bytes(32)); break; } catch { /* not a valid P-256 scalar */ } }
    const pub = ecdh.getPublicKey(), b64 = (x) => Buffer.from(x).toString('base64url');
    const privateKey = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64(ecdh.getPrivateKey()), x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)) } });
    return { privateKey, publicKey: crypto.createPublicKey(privateKey) };
  };
  crypto.randomInt = (min, max, cb) => {
    if (typeof max !== 'number') { cb = max; max = min; min = 0; }
    const range = max - min, lim = 281474976710656 - (281474976710656 % range);
    let x; do x = bytes(6).readUIntBE(0, 6); while (x >= lim);
    if (typeof cb !== 'function') return min + (x % range);
    later(cb, min + (x % range));
  };
}
// kernelRandom:end
const http = require('http'), net = require('net'), path = require('path'), fs = require('fs');

const PORT = Number(process.env.PT_PROXY_PORT || 3000);
const CHROMIUM_PORT = Number(process.env.PT_CHROMIUM_PORT || 9222);
const INJECTOR_WAIT_MS = 5000;
/** The longest a target is held for the injector session to prepare it, its document request too (part 2). */
const PREPARE_WAIT_MS = 2000;
// One try of the session, from asking Chromium for its version to the session attached. A try that
// takes longer is dropped and made again: a request or a handshake caught by a Chromium killed as it
// started (a restart the create asks for) can hang with no error and no close, and a session that
// never attaches holds every client (Dev, 2026-12-03: 4 of 30 restarted guests, old supervisor and
// new, never let a client through in 30 s). Under INJECTOR_WAIT_MS, so it is back before a client
// that waits that long goes through without the fingerprint.
const INJECTOR_TRY_MS = 3000;
/** The create's console_events (browsers/service.ts): part 4 is off. The create puts it in the env
 *  (image.ts CONSOLE_EVENTS_ENV) and writes it as a file beside the launch settings
 *  (CONSOLE_EVENTS_FILE), read at each client and each target: a guest restored from the template's
 *  image may start this proxy before the host wrote the create's env (image.ts CAPTURE_HOLD). */
const CONSOLE_EVENTS_FILE = process.env.PT_CONSOLE_EVENTS_FILE || '/var/lib/pt-browser-launch/console-events';
const consoleEvents = () => process.env.PT_BROWSER_CONSOLE_EVENTS === '1' || require('fs').existsSync(CONSOLE_EVENTS_FILE)
  || (LIVE && liveOpts().PT_BROWSER_CONSOLE_EVENTS === '1');
const UPGRADE_WAIT_MS = 15000;
const CHROMIUM_POLL_MS = 50;
/** Part 12 (fast ready): read at each try of the session and at each client, from the env (a guest restored
 *  from the template's image has it once its proxy is released). Never a live image's. */
const fastReady = () => !LIVE && process.env.PT_BROWSER_FAST_READY === '1';
/** Part 12: how often the session tries Chromium's port while Chromium is still starting. */
const FAST_POLL_MS = 5;
/** Part 12: the fast polls run only this long after this proxy's start or after an attached session closed (a
 *  Chromium restarting); past it a Chromium that is down is looked for at CHROMIUM_POLL_MS, as without part 12.
 *  Monotonic time: a prestarted proxy is released before the host steps a restored guest's wall clock forward
 *  from the capture's time (image.ts LIVE_CLOCK), so Date.now() would jump by the image's age. */
const FAST_WINDOW_MS = 15000;
let fastUntil = performance.now() + FAST_WINDOW_MS;
/** Part 12's polls now: the setting, inside the window. */
const fastPoll = () => fastReady() && performance.now() < fastUntil;
const EXIT_HOLD_FILE = process.env.PT_EXIT_HOLD_FILE || '/var/lib/pt-browser-launch/exit-hold';
const EXIT_REFUSED_FILE = process.env.PT_EXIT_REFUSED_FILE || '/var/lib/pt-browser-launch/exit-refused';
const EXIT_HOLD_WAIT_MS = Number(process.env.PT_EXIT_HOLD_WAIT_MS || 30000);
const EXIT_HOLD_POLL_MS = 20;
/** The refused exit check's code (a-z, 0-9, _), or null while there is none. */
const exitRefused = () => {
  try { return require('fs').readFileSync(EXIT_REFUSED_FILE, 'utf8').replace(/[^a-z0-9_]/g, '').slice(0, 64) || 'browser_init_failed'; }
  catch { return null; }
};
const KEEP_PAGE_MS = 1000;
/** The longest the page keeper waits between tries of its session (part 5). */
const KEEP_RETRY_MAX_MS = 1000;
/** Browsers that read like a person's (image.ts HUMAN_ENV, config.ts browserHumanLikeEnabled): part 2's
 *  start-page focus and 6. In the env the capture hold exports before this proxy starts. */
const HUMAN = process.env.PT_BROWSER_HUMAN === '1';
const log = (...a) => console.log('[pt-cdp-proxy]', ...a);
// The proxy's own start, once, when its injector session first attaches ([cdp-proxy] timing): boot is node's
// start to here (booting and compiling this file), listen is here to the port taking clients (a create
// returns once it does), injector is here to Chromium answering and the session attached (a client is
// held until then). With the control plane's [browser-timing] ready= (browsers/service.ts) it splits a
// create's connect into the proxy's start and Chromium's.
const T0 = performance.now();
const startTiming = { listen: null, logged: false };

/** A live image (above). The run directory is root's: the supervisor writes the release there. */
const LIVE = !!process.env.PT_BROWSER_LIVE_CLASS;
const RUN_DIR = process.env.PT_RUN_DIR || '/run/pt-browser';
const LIVE_RELEASED = `${RUN_DIR}/released`;
const LIVE_MODE = `${RUN_DIR}/live-mode`;
/** The create's options as the supervisor wrote them at the release (PT_BROWSER_CDP_ACCESS,
 *  PT_BROWSER_CONSOLE_EVENTS lines): a live proxy's own env is the builder's, which has none. */
const LIVE_OPTS = `${RUN_DIR}/live-opts`;
/** The pids of the image's renderers and network service the supervisor killed at the release. */
const LIVE_KILLED = `${RUN_DIR}/live-killed`;
/** The longest liveApply waits for Chromium to stop listing them before it makes the first tab. */
const LIVE_DEATHS_MS = 3000;
/** Made by the supervisor for this proxy (the browser user's, in the root-owned run directory):
 *  LIVE_APPLIED says the identity went on. A proxy started again after that (the watch's restart, a
 *  crash) must never apply it again: that closes every page, the client's included. */
const LIVE_APPLIED = `${RUN_DIR}/live/applied`;
/** The window a new page of the builder's Chromium gets (its --window-size: the class's
 *  PT_BROWSER_WINDOW). A page whose window has it is given the fingerprint's instead (prepare). */
const BUILDER_WINDOW = String(process.env.PT_BROWSER_WINDOW || '').split(',').map(Number);
/** How often a held live session looks for the release. */
const LIVE_POLL_MS = 5;
/** The longest liveApply waits for its first tab to answer the zone read (a few ms when it does). */
const LIVE_READ_MS = 3000;
const released = () => !LIVE || require('fs').existsSync(LIVE_RELEASED);
const liveMode = () => { try { return require('fs').readFileSync(LIVE_MODE, 'utf8').trim(); } catch { return ''; } };
let opts = null;
function liveOpts() {
  if (opts) return opts;
  let t = '';
  try { t = require('fs').readFileSync(LIVE_OPTS, 'utf8'); } catch { /* none written */ }
  const o = Object.fromEntries(t.split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  if (released()) opts = o;
  return o;
}
/** The live identity went on (or this proxy has none to apply): once per image, across restarts. */
let liveDone = !LIVE || require('fs').existsSync(LIVE_APPLIED);
const markApplied = () => {
  liveDone = true;
  try { require('fs').writeFileSync(LIVE_APPLIED, ''); } catch (e) { log('live image: the applied mark was not written:', e.message); }
};
/** The browser target of the image's own Chromium, seen before the release: one the supervisor is
 *  replacing ("restart") never takes clients. */
let imageBrowser = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** n bytes from the kernel's pool, which the host reseeds at every restore. */
function urandom(n) {
  const fs = require('fs'), b = Buffer.alloc(n), fd = fs.openSync('/dev/urandom', 'r');
  try { for (let o = 0; o < n;) o += fs.readSync(fd, b, o, n - o, null); } finally { fs.closeSync(fd); }
  return b;
}

const keep = new Set(['upgrade', 'connection', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']);
const local = (s) => s.remoteAddress === s.localAddress || /^(::ffff:)?127\./.test(s.remoteAddress || '') || s.remoteAddress === '::1';
// The browser target's path, as Chromium names it on /json/version; null while it does not answer.
// An answer cut off by a Chromium that went away (no 'end', and no error on the request) is no answer.
const browserVersion = () => new Promise((resolve) => {
  const g = http.get({ host: '127.0.0.1', port: CHROMIUM_PORT, path: '/json/version', timeout: 5000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (d) => { b += d; });
    r.on('end', () => {
      try {
        const v = JSON.parse(b);
        const m = /^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(v.webSocketDebuggerUrl);
        resolve(m ? { path: m[1], product: String(v.Browser || '') } : null);
      } catch { resolve(null); }
    });
    r.on('close', () => resolve(null)); r.on('error', () => resolve(null));
  });
  g.on('error', () => resolve(null)); g.on('timeout', () => { g.destroy(); resolve(null); });
});
const browserPath = async () => (await browserVersion())?.path ?? null;
/** Part 12: resolves once something takes a bare connection on Chromium's port (closed at once, no request
 *  sent), trying every FAST_POLL_MS, once `stop()` is true, or after a second (well inside a try's
 *  INJECTOR_TRY_MS: the version read then fails and the next try starts, as each poll did). */
async function chromiumListening(stop) {
  for (const end = performance.now() + 1000; !stop() && performance.now() < end;) {
    const up = await new Promise((resolve) => {
      const s = net.connect(CHROMIUM_PORT, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => { s.destroy(); resolve(false); });
    });
    if (up) return;
    await sleep(FAST_POLL_MS);
  }
}

// ── the fingerprint ─────────────────────────────────────────────────────────

// The create's (PT_BROWSER_FP), unless a launch replaced it (browsers/proxy.ts applyLaunch: a
// fingerprint drawn again for the proxy's exit), which is read again each time the session opens:
// the launch restarts Chromium, and the session opens again on the new one.
const FP_FILE = process.env.PT_BROWSER_FP_FILE || '/var/lib/pt-browser-launch/fp';
const decode = (b64, from) => {
  try { return JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); }
  catch (e) { log(`${from} is not base64 JSON; running without it:`, e.message); return null; }
};
const loadFp = () => {
  let f = '';
  try { f = require('fs').readFileSync(FP_FILE, 'utf8').trim(); } catch { /* none written */ }
  if (f) { const v = decode(f, FP_FILE); if (v) return v; }
  return process.env.PT_BROWSER_FP ? decode(process.env.PT_BROWSER_FP, 'PT_BROWSER_FP') : null;
};
let fp = loadFp();

// ── a warm-pool claim's viewport ────────────────────────────────────────────

/** A warm-pool claim with a viewport (browsers/warmPool.ts, image.ts claimViewportCmd) writes the
 *  browser's fingerprint with the window that viewport needs (FP_FILE) and a nonce here, root's, then
 *  sends this proxy SIGUSR2. The window goes on the open pages and every later one (injector.refit),
 *  then `refit <nonce>: window WxH` is logged, which the claim waits for: only then is the browser
 *  handed out. `refit <nonce> failed` when there was nothing to apply it to. */
const REFIT_FILE = path.join(path.dirname(FP_FILE), 'refit');
/** How long a refit waits for the injector session (a Chromium starting again) before it fails. */
const REFIT_WAIT_MS = 5000;
/** The window before the claim's, once one was applied: a new window that has it is resized too. */
let refitted = null;
/** The claim's nonce last refitted: a fit's signal (part 10) finds the claim's file still there, and does
 *  not refit again. */
let refitNonce = '';
/** The browser's platform switched while it runs (guest/captcha-agent.cjs, the platform rung, browserPlatformAuto): root
 *  writes the fingerprint with the other platform's identity (FP_FILE) and a nonce here, then sends this proxy SIGUSR2.
 *  Every session it prepared gets the new identity for its next document: the user agent and its client hints, and
 *  the init script (the old one removed, the new one added); a worker started from then on gets it too. Chromium is not
 *  restarted, so a client stays connected; its pages run the new identity once they load again, which the agent does.
 *  `persona <nonce>: <platform> (<n> sessions)` is logged once done, which the agent waits for; `persona <nonce>
 *  failed` when there was no session or no fingerprint. */
const PERSONA_FILE = path.join(path.dirname(FP_FILE), 'persona');
/** The last switch put on: its nonce, if root's file is still there at a later SIGUSR2, is no request (a refit is). */
let personaDone = '';
function personaRequest() {
  let nonce = '';
  try { nonce = fs.readFileSync(PERSONA_FILE, 'utf8').trim(); } catch { return false; }
  if (!/^[\w-]{1,64}$/.test(nonce) || nonce === personaDone) return false;
  personaDone = nonce;
  // The agent (root) removes it once it reads the answer; this proxy (kernel) cannot in root's directory.
  try { fs.unlinkSync(PERSONA_FILE); } catch { /* root's */ }
  (async () => {
    if (!injector.ok) await Promise.race([injector.ready, sleep(REFIT_WAIT_MS)]);
    const r = injector.repersona ? await injector.repersona() : null;
    log(r ? `persona ${nonce}: ${r.platform} (${r.n} sessions)` : `persona ${nonce} failed: no fingerprint or no session`);
  })().catch((e) => log(`persona ${nonce} failed: ${e.message}`));
  return true;
}
process.on('SIGUSR2', () => {
  // A person's window's requests first (part 10): they only queue; then a switch of platform, or a refit.
  const fit = fitRequests();
  if (personaRequest()) return;
  let nonce = '';
  try { nonce = fs.readFileSync(REFIT_FILE, 'utf8').trim(); } catch { /* none written */ }
  if (!/^[\w-]{1,64}$/.test(nonce)) { if (!fit) log('refit: SIGUSR2 with no request'); return; }
  if (fit && nonce === refitNonce) return;
  refitNonce = nonce;
  (async () => {
    if (!injector.ok) await Promise.race([injector.ready, sleep(REFIT_WAIT_MS)]);
    const r = injector.refit ? await injector.refit() : null;
    log(r ? `refit ${nonce}: window ${r.window.width}x${r.window.height} (${r.n} open resized)` : `refit ${nonce} failed: no fingerprint or no session`);
  })().catch((e) => log(`refit ${nonce} failed: ${e.message}`));
});

// ── a person's window (part 10 above) ───────────────────────────────────────

/** The control plane's requests (image.ts FIT_DIR, root's), one file each, named by its nonce. */
const FIT_DIR = path.join(path.dirname(FP_FILE), 'fit');
/** What the control plane looks for in this file before it asks (image.ts FIT_MARK). */
const FIT_MARK = 'pt-window-fit/v1';
/** A request file older than this (one its command left behind) is not acted on. */
const FIT_STALE_MS = 30000;
/** This proxy puts a handoff's windows back by itself this long before its end (the end its first fit named,
 *  counted from that request file's mtime: the moment the control plane asked, not when this proxy got to it). */
const FIT_EARLY_MS = 2000;
/** How often windows that could not go back (Chromium refused, no session yet) are tried again. */
const FIT_RETRY_MS = 1000;
/** How long after a handoff closed (its first restore) its windows are still tried: then they are let go, with a
 *  log line, and keep the size they have. The agent has been acting since the end (the control plane waits
 *  RESTORE_WAIT_MS at most), so a window snapped back much later could move under it mid-action, and a record
 *  that cannot be cleared would refuse every later handoff's fit. (PT_FIT_GIVE_UP_MS: tests only.) */
const FIT_GIVE_UP_MS = Number(process.env.PT_FIT_GIVE_UP_MS) > 0 ? Number(process.env.PT_FIT_GIVE_UP_MS) : 60000;
/** Where the handoffs' saved windows are kept (image.ts makes it, this proxy's user's): a proxy started again (its
 *  watch, a stall, RESTART_CDP_PROXY_CMD) reads them back, re-arms their timers and still puts them back. The
 *  supervisor empties RUN_DIR only when it starts Chromium again too, whose windows then open at their own size. */
const FIT_STATE = path.join(process.env.PT_FIT_STATE_DIR || `${RUN_DIR}/fit-state`, 'state.json');
/** How long a fit waits for the page to read its new size after the resize. */
const FIT_SETTLE_MS = 1500;
/** How long a size read in the page may take (a page whose script never yields does not answer). */
const FIT_READ_MS = 1000;
/** The world the proxy reads a page's size in: its own, so no page script stands in for innerWidth. */
const FIT_WORLD = '__pt_fit__';
/** By handoff: its windows' bounds before its first fit of each (windowId -> bounds), whether it ended
 *  (restored: no fit after), its end (epoch ms), the timer that restores it before that end, and the timer that
 *  tries again windows that did not go back. Kept in FIT_STATE as it changes. */
const fits = new Map();
/** Requests already read (by nonce): a later signal finds their files until their commands remove them. */
const fitNonces = new Set();
let fitting = Promise.resolve();

/** Every request in FIT_DIR not read yet, queued in the order read. True when there was one. */
function fitRequests() {
  let names = [];
  try { names = fs.readdirSync(FIT_DIR); } catch { return false; }
  let any = false;
  for (const n of names) {
    if (!/^[0-9a-f]{8,64}$/.test(n) || fitNonces.has(n)) continue;
    let r = null, at = 0;
    try {
      const file = path.join(FIT_DIR, n);
      at = fs.statSync(file).mtimeMs;
      if (Date.now() - at > FIT_STALE_MS) continue;
      r = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { continue; }
    fitNonces.add(n);
    if (fitNonces.size > 256) fitNonces.delete(fitNonces.values().next().value);
    any = true;
    fitting = fitting.then(() => fitOne(n, r, at)).catch((e) => log(`fit ${n} refused: ${e.message}`));
  }
  return any;
}

/** One request: `fit` {handoff, ms (to the handoff's end when the control plane asked, `at`: the request file's
 *  mtime), target, width, height, min ([w, h] of the smallest window), max ([w, h] of the largest viewport)} or
 *  `restore` {handoff}. Refusals throw, a restore that left a window where it was included. */
async function fitOne(n, r, at = Date.now()) {
  if (!r || typeof r.handoff !== 'string' || !/^[\w-]{1,80}$/.test(r.handoff)) throw new Error('not a request');
  if (!injector.ok) await Promise.race([injector.ready, sleep(REFIT_WAIT_MS)]);
  if (r.op === 'restore') {
    const k = await restoreFit(r.handoff, true);
    log(`fit ${n}: restored ${k} window(s) of ${r.handoff} (${FIT_MARK})`);
    return;
  }
  if (r.op !== 'fit') throw new Error(`no such request: ${String(r.op).slice(0, 20)}`);
  if (!injector.fit) throw new Error('no session on the browser');
  const x = await injector.fit({ ...r, deadline: at + (Number(r.ms) || 0) });
  log(`fit ${n}: viewport ${x.viewport[0]}x${x.viewport[1]} window ${x.window.width}x${x.window.height} (asked ${r.width}x${r.height})`);
}

/** Whether what a handoff's fits owed may have been lost: FIT_STATE was there but could not be read, or held a
 *  record that was not one. Only then does a restore of a handoff this proxy has no record of fall back to the
 *  fingerprint's window (restoreFit): a missing FIT_STATE is nothing owed, since every window's bounds are saved
 *  before it moves, and a fit whose save failed does not move it. */
let fitStateLost = false;

/** Window bounds as Chromium takes them: whole numbers, a size Chromium can draw. */
const windowBounds = (b) => !!b && typeof b === 'object' && [b.left, b.top, b.width, b.height].every(Number.isSafeInteger)
  && Math.abs(b.left) <= 100000 && Math.abs(b.top) <= 100000 && b.width >= 1 && b.width <= 100000 && b.height >= 1 && b.height <= 100000;

/** FIT_STATE as it is now: what a proxy started again needs (the ended handoffs are kept to refuse a late fit).
 *  False when it could not be written. */
function saveFits() {
  const out = {};
  for (const [id, st] of fits) out[id] = { closed: st.closed, closedAt: st.closedAt, deadline: st.deadline, windows: [...st.windows], ...(st.lost ? { lost: true } : {}) };
  try {
    fs.writeFileSync(FIT_STATE + '.new', JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(FIT_STATE + '.new', FIT_STATE);
    return true;
  } catch (e) { log(`fit: state not saved: ${e.message}`); return false; }
}

/** A handoff's restore before its end, on the requests' queue: a fit running then ends before its window goes back. */
function arm(id, st) {
  clearTimeout(st.timer); st.timer = null;
  if (st.closed || st.deadline === null) return;
  st.timer = setTimeout(() => {
    fitting = fitting.then(() => restoreFit(id)).then((k) => log(`fit: restored ${k} window(s) of ${id} before its end`), (e) => log(`fit: ${id} not restored before its end: ${e.message}`));
  }, Math.min(Math.max(0, st.deadline - FIT_EARLY_MS - Date.now()), 2 ** 31 - 1));
}

/** Windows that did not go back (or a fallback that did not finish) are tried again every FIT_RETRY_MS, for as
 *  long as they are left, until FIT_GIVE_UP_MS after the handoff closed (restoreFit). */
function retryLater(id, st) {
  if (st.retry) return;
  st.retry = setTimeout(() => {
    st.retry = null;
    fitting = fitting.then(() => restoreFit(id)).then((k) => log(`fit: restored ${k} window(s) of ${id} on a retry`), () => { /* retried again */ });
  }, FIT_RETRY_MS);
}

/** A handoff's state, made on its first request (`deadline`: its end, epoch ms; null: a restore of a handoff this
 *  proxy never fitted, which leaves one ended). */
function fitState(id, deadline) {
  let st = fits.get(id);
  if (st) return st;
  st = { windows: new Map(), closed: deadline === null, closedAt: deadline === null ? Date.now() : null, deadline, timer: null, retry: null, lost: false };
  fits.set(id, st);
  arm(id, st);
  // Only one handoff at a time is a browser's: the ended ones are kept only to refuse a late fit.
  for (const [k, s] of fits) { if (fits.size <= 32) break; if (s.closed && !s.windows.size && !s.lost && k !== id) fits.delete(k); }
  return st;
}

// A proxy started again: the handoffs it had, their timers, and the windows it still owes. A window whose saved
// bounds are not bounds is never sent to Chromium; it and a file that cannot be read count as lost (fitStateLost).
(() => {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(FIT_STATE, 'utf8')); } catch (e) {
    if (e && e.code === 'ENOENT') return;
    fitStateLost = true; log(`fit: ${FIT_STATE} could not be read (${e.message}): a restore with no record falls back to the fingerprint's window`); return;
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) { fitStateLost = true; log(`fit: ${FIT_STATE} is not a state`); return; }
  for (const [id, x] of Object.entries(saved)) {
    if (!/^[\w-]{1,80}$/.test(id) || !x || typeof x !== 'object' || !Array.isArray(x.windows)) { fitStateLost = true; continue; }
    const windows = new Map();
    for (const w of x.windows) {
      if (Array.isArray(w) && w.length === 2 && Number.isSafeInteger(w[0]) && windowBounds(w[1])) {
        windows.set(w[0], { left: w[1].left, top: w[1].top, width: w[1].width, height: w[1].height });
      } else fitStateLost = true;
    }
    const st = { windows, closed: !!x.closed, closedAt: Number.isFinite(x.closedAt) ? x.closedAt : x.closed ? Date.now() : null,
      deadline: Number.isFinite(x.deadline) ? x.deadline : null, timer: null, retry: null, lost: x.lost === true };
    fits.set(id, st);
    arm(id, st);
    if (st.closed && (st.windows.size || st.lost)) retryLater(id, st);
  }
  if (fitStateLost) log(`fit: ${FIT_STATE} held records that are not ones: a restore with no record falls back to the fingerprint's window`);
  if (fits.size) log(`fit: ${fits.size} handoff(s) read back from ${FIT_STATE}`);
})();

/** The page windows Chromium has now, by windowId (null when it could not say: no session). */
async function pageWindows() {
  if (!injector.send) return null;
  const t = await injector.send('Target.getTargets');
  if (!t || !Array.isArray(t.targetInfos)) return null;
  const out = new Map();
  for (const x of t.targetInfos) {
    if (x.type !== 'page') continue;
    const w = await injector.send('Browser.getWindowForTarget', { targetId: x.targetId });
    if (!w) return null;
    out.set(w.windowId, w.bounds);
  }
  return out;
}

/**
 * A handoff's windows back to their bounds before its first fit; it takes no fit from now on. How many went back.
 * A window only leaves the list once it is back, or gone (its tab closed, Chromium started again): one Chromium
 * refused, or with no session to send on, stays, is tried again every FIT_RETRY_MS, and makes this throw, so the
 * control plane hears it did not go back; FIT_GIVE_UP_MS after the handoff closed it is let go instead (logged), and
 * keeps the size it has. Each window is put back to its normal state first (putBack).
 * A restore the control plane asks for (`asked`) of a handoff this proxy has no record of, while what it owed may
 * have been lost (fitStateLost), puts every page window still off the fingerprint's window back to it, as a
 * warm-pool claim's refit does. The handoff is closed to fits at once, but owes that (`lost`) until it is done:
 * one that could not finish throws and is tried again, never counted done. With FIT_STATE intact, a handoff with
 * no record owes nothing (the fit was refused before any window moved): no window is touched.
 */
async function restoreFit(id, asked = false) {
  const known = fits.has(id);
  const st = fitState(id, null);
  st.closed = true;
  if (st.closedAt === null) st.closedAt = Date.now();
  clearTimeout(st.timer); st.timer = null;
  // The window a page window starts with: the fingerprint's (refit keeps fp current), else Chromium's --window-size.
  const own = fp && fp.window && fp.workArea ? { left: 0, top: fp.workArea.top, width: fp.window.width, height: fp.window.height }
    : BUILDER_WINDOW.length === 2 && BUILDER_WINDOW.every((x) => x > 0) ? { left: 0, top: 0, width: BUILDER_WINDOW[0], height: BUILDER_WINDOW[1] } : null;
  if (!known && asked && fitStateLost && own) st.lost = true;
  if (st.lost && !own) { st.lost = false; log(`fit: ${id}'s windows have no size to go back to (no fingerprint, no --window-size)`); }
  let n = 0, why = '';
  // Always on the requests' queue (fitOne, the timers), so no fit is half done.
  if (st.lost) {
    const wins = await pageWindows();
    if (!wins) why = 'no session yet';
    else {
      for (const [windowId, b] of wins) {
        if (b.width === own.width && b.height === own.height && (b.windowState || 'normal') === 'normal') continue;
        if (!await putBack(windowId, own)) { why = `Chromium refused window ${windowId}'s bounds`; break; }
        n++;
      }
      if (!why) st.lost = false;
    }
  }
  if (!st.lost) {
    for (const [windowId, bounds] of [...st.windows]) {
      if (await putBack(windowId, bounds)) { st.windows.delete(windowId); n++; }
    }
    if (st.windows.size) {
      const wins = await pageWindows();
      if (wins) for (const windowId of [...st.windows.keys()]) if (!wins.has(windowId)) st.windows.delete(windowId);
      why = injector.send ? 'Chromium refused their bounds' : 'no session yet';
    }
  }
  if (st.windows.size || st.lost) {
    if (Date.now() - st.closedAt >= FIT_GIVE_UP_MS) {
      // Let go: they keep the size they have, and no later handoff's fit waits on them.
      log(`fit: gave up putting back ${st.lost ? 'the page windows' : `${st.windows.size} window(s)`} of ${id}, ${Math.round((Date.now() - st.closedAt) / 1000)} s after it ended (${why}); they keep their size`);
      st.windows.clear(); st.lost = false;
      clearTimeout(st.retry); st.retry = null;
      saveFits();
      return n;
    }
    saveFits();
    retryLater(id, st);
    throw new Error(st.lost ? `${id}'s windows not put back to the fingerprint's (${why}); trying again`
      : `${st.windows.size} window(s) of ${id} not put back (${why}); trying again`);
  }
  saveFits();
  clearTimeout(st.retry); st.retry = null;
  return n;
}

/** One window to `bounds`: back to its normal state first, since Chromium sizes no window that is fullscreen,
 *  maximized or minimized (a desktop build refuses: "restore it to normal state first"; a headless one answers {}
 *  and only leaves fullscreen, to the size it had before); a page that went fullscreen during the handoff (its
 *  video, element.requestFullscreen) leaves it. True once the window reads back normal at that size. */
async function putBack(windowId, bounds) {
  if (!injector.send) return false;
  await injector.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
  if (!await injector.send('Browser.setWindowBounds', { windowId, bounds })) return false;
  const now = await injector.send('Browser.getWindowBounds', { windowId });
  const b = now && now.bounds;
  return !!b && (b.windowState || 'normal') === 'normal' && b.width === bounds.width && b.height === bounds.height;
}

/** The viewport for a person's area `ask` ({width, height}): the area itself when its window (the
 *  viewport and `frame`) lies between the smallest window `min` and the work area `avail`, and the viewport
 *  within `max`; else the area scaled, its shape kept, to the size nearest it that does; else (no size of
 *  that shape fits) scaled to the smallest that reaches the minimum, each side then clamped on its own. */
function fitViewport(ask, frame, avail, min, max) {
  const hi = { width: Math.min(max[0], avail.width - frame.width), height: Math.min(max[1], avail.height - frame.height) };
  const lo = { width: Math.min(hi.width, Math.max(1, min[0] - frame.width)), height: Math.min(hi.height, Math.max(1, min[1] - frame.height)) };
  const sLo = Math.max(lo.width / ask.width, lo.height / ask.height), sHi = Math.min(hi.width / ask.width, hi.height / ask.height);
  const s = sLo <= sHi ? Math.min(Math.max(1, sLo), sHi) : sLo;
  const c = (v, a, b) => Math.min(Math.max(Math.round(v), a), b);
  return { width: c(ask.width * s, lo.width, hi.width), height: c(ask.height * s, lo.height, hi.height) };
}

// ── downloads (part 6 above) ────────────────────────────────────────────────

/** Empty: no downloads session (a test's stand-in Chromium that speaks no CDP). */
const DL = process.env.PT_CDP_DOWNLOAD_DIR ?? '/var/lib/platinum-browser/downloads';
/** Bytes a file, bytes in all, files in all, and how long a download may go without progress
 *  (browsers/files.ts DOWNLOAD_FILE_MAX, ...; a test sets smaller ones). */
const [DL_FILE_MAX, DL_TOTAL_MAX, DL_FILES_MAX, DL_STALL_MS] = (process.env.PT_CDP_DOWNLOAD_CAPS || '268435456,1073741824,1000,180000').split(',').map(Number);
/** Chromium's own folder, where a download goes once a client's behavior was reset (outside the guest the
 *  managed policy points it at DL too). A download that lands there is moved, never copied. */
const DL_HOME = path.join(process.env.HOME || '/', 'Downloads');
/** The running downloads, for the API to list and cancel (browsers/files.ts): beside DL, not in it. */
const DL_RUNNING = path.join(path.dirname(DL), '.pt-running.json');
/** A name the API lists and deletes (browsers/files.ts fileName). */
const dlOk = (n) => /^[^/.\x00-\x1f\x7f][^/\x00-\x1f\x7f]*$/.test(n) && Buffer.byteLength(n) <= 255 && !n.endsWith('.crdownload');
/** The site's name as one dlOk takes, with room for " (999)": its last part, no control character or
 *  leading dot, a partial's ending renamed, the stem cut to fit. */
function dlName(s) {
  const n = path.basename(String(s || '')).replace(/[\x00-\x1f\x7f]/g, '').replace(/^\.+/, '').replace(/\.crdownload$/, '.download');
  const e = path.extname(n).slice(0, 20);
  let b = Array.from(n.slice(0, n.length - path.extname(n).length));
  while (Buffer.byteLength(b.join('') + e) > 248) b.pop();
  return b.length ? b.join('') + e : 'download' + e;
}
/** guid -> { name, got: bytes received, total, t0: begun, at: last progress, cut }: every download Chromium has not finished. */
const dls = new Map();
/** The injector session's send, once it is open. */
let dlSend = null;
/** The listable files ([name, size]) as last read, and the folder's mtime then: read again only when it changed. */
let dlSeen = { m: -1n, files: [] };
/** Bytes and count of the files the API lists; a running download's (its GUID name, or `skip`) is counted as running. */
function dlKept(skip) {
  let m = -2n, bytes = 0, n = 0;
  try { m = fs.statSync(DL, { bigint: true }).mtimeNs; } catch { /* none yet */ }
  if (m !== dlSeen.m) {
    const files = [];
    try { for (const f of fs.readdirSync(DL)) if (dlOk(f)) try { const st = fs.lstatSync(path.join(DL, f)); if (st.isFile()) files.push([f, st.size]); } catch { /* gone */ } } catch { /* none yet */ }
    dlSeen = { m, files };
  }
  for (const [f, size] of dlSeen.files) if (f !== skip && !dls.has(f)) { bytes += size; n++; }
  return { bytes, n };
}
/** Cancel in every context: a download of a context a client made is cancelled only with its id. */
const dlCancel = (guid) => dlSend && dlSend('Target.getBrowserContexts').then((r) => {
  for (const c of [0, ...((r && r.browserContextIds) || [])]) dlSend('Browser.cancelDownload', c ? { guid, browserContextId: c } : { guid });
});
/** The running downloads as the API shows them, written whole (a reader never sees half). */
function dlShow() {
  try {
    fs.writeFileSync(DL_RUNNING + '~', JSON.stringify([...dls].filter(([, x]) => !x.cut).map(([guid, x]) => ({ guid, name: x.name, received_bytes: x.got, total_bytes: x.total, started_at: new Date(x.t0).toISOString() }))));
    fs.renameSync(DL_RUNNING + '~', DL_RUNNING);
  } catch { /* no folder yet */ }
}
// A download without progress for DL_STALL_MS (a server that stopped sending) is cancelled and counts no more.
setInterval(() => {
  for (const [guid, x] of dls) if (Date.now() - x.at > DL_STALL_MS) { log(`download "${x.name}" made no progress in ${DL_STALL_MS} ms: cancelled`); dlCancel(guid); dls.delete(guid); dlShow(); }
}, Math.min(30000, DL_STALL_MS / 4)).unref();
function onDownload(method, p) {
  if (method === 'Browser.downloadWillBegin') return void (dls.set(p.guid, { name: dlName(p.suggestedFilename), got: 0, total: 0, t0: Date.now(), at: Date.now() }), dlShow());
  const d = dls.get(p.guid), f = p.filePath, here = !!f && path.dirname(f) === DL, mine = here || (!!f && path.dirname(f) === DL_HOME);
  if (!d) return;
  if ((p.receivedBytes || 0) > d.got) d.at = Date.now();
  d.got = p.receivedBytes || 0;
  d.total = p.totalBytes || 0;
  // Every download still running counts (one already cancelled no more), so parallel ones cannot pass the total
  // together; one that finished before its cancel landed is judged again, as it is.
  const k = dlKept(here ? path.basename(f) : '');
  let active = 0, n = 0;
  for (const x of dls.values()) if (!x.cut || x === d) { active += x.got; n++; }
  const over = d.got > DL_FILE_MAX || k.bytes + active > DL_TOTAL_MAX || k.n + n > DL_FILES_MAX;
  if (p.state === 'inProgress') {
    if (over && !d.cut) { d.cut = 1; dlCancel(p.guid); }
    return dlShow();
  }
  dls.delete(p.guid);
  dlShow();
  if (p.state !== 'completed' || !f || (here && !over && dlOk(path.basename(f)) && path.basename(f) !== p.guid)) return;
  // Over a cap: not kept. Else under a temporary name first (a dot name is never listed), then the first free name.
  const tmp = path.join(DL, '.pt-' + p.guid), ext = path.extname(d.name), base = d.name.slice(0, d.name.length - ext.length);
  try {
    if (over) throw Error(`over the cap (${d.got} bytes; ${k.n} files, ${k.bytes} bytes kept)`);
    if (mine) fs.renameSync(f, tmp); else fs.copyFileSync(f, tmp, fs.constants.COPYFILE_EXCL);
    for (let i = 0; ; i++) {
      try { fs.linkSync(tmp, path.join(DL, i ? `${base} (${i})${ext}` : d.name)); break; } catch (e) { if (e.code !== 'EEXIST' || i > 999) throw e; }
    }
  } catch (e) { log(`download "${d.name}" not kept:`, e.message); if (mine) fs.rm(f, () => {}); }
  fs.rm(tmp, () => {});
  dlSeen.m = -1n;
}

// Beside this file, found from the path node was given (the guest ships this file minified, and
// a minified module has no directory name of its own).
const { scriptFor } = require(path.join(path.dirname(process.argv[1]), 'stealth.cjs'));

/** Chrome's GREASE brand list for a major version (its user-agent utils; the same function as
 *  fingerprint.ts chromeBrands, which a test holds to this one). */
function chromeBrands(major, fullVersion) {
  const chars = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
  const grease = `Not${chars[major % chars.length]}A${chars[(major + 1) % chars.length]}Brand`;
  const greaseVersion = ['8', '99', '24'][major % 3];
  const order = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]][major % 6];
  const list = (full) => {
    const out = new Array(3);
    out[order[0]] = { brand: grease, version: full ? `${greaseVersion}.0.0.0` : greaseVersion };
    out[order[1]] = { brand: 'Chromium', version: full ? fullVersion : String(major) };
    out[order[2]] = { brand: 'Google Chrome', version: full ? fullVersion : String(major) };
    return out;
  };
  return { brands: list(false), fullVersionList: list(true) };
}

/** The Chromium that answers may not be the build the fingerprint was drawn for (an image pin
 *  moved without fingerprint.ts CHROME_FULL_VERSION): the UA and the client hints then name the
 *  real one, so they never disagree with what the engine does, and it is logged. */
function matchVersion(f, product) {
  const full = /\/(\d+\.\d+\.\d+\.\d+)$/.exec(product)?.[1];
  if (!full || f.uaMetadata.fullVersion === full) return f;
  log(`the fingerprint names Chrome ${f.uaMetadata.fullVersion}, Chromium is ${full}; following Chromium`);
  const major = Number(full.split('.')[0]);
  return {
    ...f,
    userAgent: f.userAgent.replace(/Chrome\/\d+\.0\.0\.0/, `Chrome/${major}.0.0.0`),
    uaMetadata: { ...f.uaMetadata, ...chromeBrands(major, full), fullVersion: full },
  };
}

// ── the injector session ────────────────────────────────────────────────────

// `ok` says whether the session is attached now; an upgrade polls it, so a session opened again
// (a new `ready`) while the upgrade waits still lets it through. `targets`: by target id, whether
// the session has attached it (`seen`) and prepared it (`done`), and a promise that settles then.
// `call` sends the session a command; `held` counts the pages being created with a URL whose
// documents it pauses, `admitting` the paused requests not yet let go, and `fetching` is the
// Fetch.enable on its way or answered.
const injector = { ws: null, ready: null, ok: false, dl: null, targets: new Map(), call: null, held: 0, admitting: 0, fetching: null, refit: null, repersona: null, fit: null, send: null, path: null };
/** The Chromium (its browser target's path) whose start page has had the focus: a session opened
 *  again on the same Chromium leaves its pages as they are. */
let focusedOn = null;
let markReady = () => {};
const resetReady = () => { injector.ok = false; injector.ready = new Promise((r) => { markReady = () => { injector.ok = true; r(); }; }); };
resetReady();
const preparation = (id) => {
  let t = injector.targets.get(id);
  if (!t) { t = { seen: false, done: false }; t.p = new Promise((r) => { t.end = () => { t.done = true; r(); }; }); injector.targets.set(id, t); }
  return t;
};
/** Settles once the session has prepared the target, or after PREPARE_WAIT_MS. */
function prepared(id) {
  const t = preparation(id);
  if (t.done) return Promise.resolve();
  return Promise.race([t.p, sleep(PREPARE_WAIT_MS)]).then(() => {
    if (!t.done) log(`warn: target ${id} was not prepared in ${PREPARE_WAIT_MS} ms; its document goes on`);
    // One the session never saw (it was down, or the target is gone) is not kept.
    if (!t.seen && injector.targets.get(id) === t) injector.targets.delete(id);
  });
}
/** A request's client hints as the fingerprint's (part 2), the rest of it as it came; null when
 *  it carries none to change. Chromium sends its own build's on a new tab's first request, which
 *  leaves before the session's override reaches the tab: Linux, and no "Google Chrome" brand. */
const sfString = (v) => `"${String(v).replace(/[\\"]/g, '\\$&')}"`;
const sfBool = (v) => (v ? '?1' : '?0');
const sfBrands = (l) => l.map((b) => `${sfString(b.brand)};v=${sfString(b.version)}`).join(', ');
const HINTS = {
  'sec-ch-ua': (m) => sfBrands(m.brands),
  'sec-ch-ua-mobile': (m) => sfBool(m.mobile),
  'sec-ch-ua-platform': (m) => sfString(m.platform),
  'sec-ch-ua-platform-version': (m) => sfString(m.platformVersion),
  'sec-ch-ua-arch': (m) => sfString(m.architecture),
  'sec-ch-ua-bitness': (m) => sfString(m.bitness),
  'sec-ch-ua-model': (m) => sfString(m.model),
  'sec-ch-ua-full-version': (m) => sfString(m.fullVersion),
  'sec-ch-ua-full-version-list': (m) => sfBrands(m.fullVersionList),
  'sec-ch-ua-wow64': (m) => sfBool(m.wow64),
  'sec-ch-ua-form-factors': (m) => m.formFactors.map(sfString).join(', '),
};
// The order Chrome 159 sends a new tab's navigation headers in (those a paused request carries;
// the network stack adds the rest around them, and puts Referer in its own place wherever it is
// given), on the wire, HTTP/1.1 and HTTP/2, a form posted into a new tab too (Upgrade-Insecure-
// Requests, User-Agent, Origin, Content-Type, Accept, as a plain Chromium sends it). Fetch.
// requestPaused gives them sorted by name and Fetch.continueRequest sends them in the order it is
// given: a request sent as it came would reach the site in an order no Chrome sends. One with a
// header this does not rank goes in the order it came, only its hints' values replaced.
const CHROME_ORDER = ['device-memory', 'sec-ch-device-memory', 'dpr', 'sec-ch-dpr', 'viewport-width', 'sec-ch-viewport-width',
  'sec-ch-viewport-height', 'rtt', 'downlink', 'ect', 'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-full-version', 'sec-ch-ua-arch',
  'sec-ch-ua-platform', 'sec-ch-ua-platform-version', 'sec-ch-ua-model', 'sec-ch-ua-bitness', 'sec-ch-ua-wow64',
  'sec-ch-ua-full-version-list', 'sec-ch-ua-form-factors', 'sec-ch-prefers-color-scheme', 'sec-ch-prefers-reduced-motion',
  'sec-ch-prefers-reduced-transparency', 'upgrade-insecure-requests', 'user-agent', 'origin', 'content-type', 'accept', 'referer'];
const rank = (name) => CHROME_ORDER.indexOf(name.toLowerCase());
/** A user agent's platform part (its first parenthesis: "Windows NT 10.0; Win64; x64", "X11; Linux x86_64"). */
const uaPlatform = (ua) => (/\(([^)]*)\)/.exec(String(ua || '')) || [])[1] || '';
function hinted(headers, m, ua) {
  let changed = false;
  const out = Object.entries(headers || {}).map(([name, value]) => {
    const h = m && HINTS[name.toLowerCase()];
    // The User-Agent with its hints where it names another platform: Chromium's own (--user-agent) is the identity it
    // started with, which a platform switch (PERSONA_FILE) replaced, and a new tab's first request comes before its
    // session's override. One of the same platform goes as it came.
    const v = h ? h(m) : ua && name.toLowerCase() === 'user-agent' && uaPlatform(value) !== uaPlatform(ua) ? ua : value;
    if (v !== value) changed = true;
    return { name, value: v };
  });
  if (!changed) return null;
  return out.every((h) => rank(h.name) >= 0) ? out.sort((a, b) => rank(a.name) - rank(b.name)) : out;
}
/** The pages a client created with a URL whose first request is still to come (part 2, the
 *  relay's createTarget answer): only that request, and a tab apart's first, is hinted. */
const fresh = new Set();
/** A page a client is creating with a URL: the session pauses every document request at the
 *  browser (admit) until `end` is called, or after PREPARE_WAIT_MS twice over. `on` settles once
 *  they are paused. Null with no session. */
function holdDocuments() {
  const call = injector.ok && injector.call;
  if (!call) return null;
  injector.held++;
  if (!injector.fetching) injector.fetching = call('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] });
  let over = false;
  const end = () => {
    if (over || injector.call !== call) return;
    over = true;
    injector.held--;
    unpause();
  };
  setTimeout(end, 2 * PREPARE_WAIT_MS);
  return { on: injector.fetching, end };
}
/** Document requests stop being paused once no page is being created and none is left paused
 *  (one Fetch.disable lets go of every paused request, its page prepared or not). */
function unpause() {
  if (injector.held || injector.admitting || !injector.fetching) return;
  injector.fetching = null;
  injector.call('Fetch.disable');
}

/** A window a saved login's page opens: a page with an opener, in a private context. */
function loginWindow({ type, openerId, browserContextId }) {
  return type === 'page' && !!openerId && privateContext(browserContextId);
}
/** A browser context the login component named private (cdp-filter.cjs header). Only a restricted
 *  browser has such contexts (the component runs only beside the filter), so the filter says which
 *  are: for the injector (loginWindow) and the origin guard (origin-guard.cjs), which leave them alone. */
function privateContext(id) {
  const f = cdpFilter();
  return !!(f && f.privateContext && f.privateContext(id));
}

function startInjector() {
  fp = released() ? loadFp() : null;
  dls.clear();
  if (!fp && !DL && !LIVE) { markReady(); return; }
  let id = 0;
  const pending = new Map();
  const send = (ws, method, params, sessionId) => new Promise((resolve) => {
    if (ws.readyState !== 1) return resolve(null);
    const i = ++id;
    pending.set(i, resolve);
    ws.send(JSON.stringify({ id: i, method, params: params || {}, ...(sessionId ? { sessionId } : {}) }));
  });
  // Whatever ends this try starts the next one, once: Chromium not answering yet, the session
  // closing, or no session attached within INJECTOR_TRY_MS. Nothing of it is kept: a document
  // pause it had on ended with it (part 2).
  // `meta`, `uaNow`: the fingerprint's client hints and user agent now (a platform switch changes them).
  let over = false, sock = null, meta = null, uaNow = null;
  const retry = (ms = LIVE ? CHROMIUM_POLL_MS : 1000) => {
    if (over) return;
    over = true; clearTimeout(guard);
    if (sock) { sock.onclose = null; try { sock.close(); } catch { /* already closed */ } }
    for (const r of pending.values()) r(null);
    pending.clear();
    Object.assign(injector, { ws: null, call: null, held: 0, admitting: 0, fetching: null, refit: null, fit: null, send: null, path: null });
    injector.targets.clear(); resetReady(); setTimeout(startInjector, ms);
  };
  const giveUp = () => { log('the injector session did not attach in time; opening it again'); retry(CHROMIUM_POLL_MS); };
  let guard = setTimeout(giveUp, INJECTOR_TRY_MS);

  (async () => {
    // Part 12: a Chromium still starting is found by its port, then read; the try's INJECTOR_TRY_MS counts
    // from there, as it did from a poll that found Chromium.
    const fast = fastPoll();
    if (fast) {
      await chromiumListening(() => over);
      if (over) return;
      clearTimeout(guard);
      guard = setTimeout(giveUp, INJECTOR_TRY_MS);
    }
    const v = await browserVersion();
    if (over) return;
    if (!v) return retry(fast ? FAST_POLL_MS : CHROMIUM_POLL_MS);
    // Null until a live image is released: its targets go on with nothing of a browser's own.
    let f = fp && matchVersion(fp, v.product);
    meta = f ? f.uaMetadata : null; uaNow = f ? f.userAgent : null;
    const ws = sock = new WebSocket(`ws://127.0.0.1:${CHROMIUM_PORT}${v.path}`);
    // A handshake that fails (refused, closed before the upgrade, or Chromium refusing the id of the
    // one it replaced) fires only `error` in Node 22: no `close`, readyState left at 0. Main ignored
    // it, so that try waited out the whole INJECTOR_TRY_MS; it is made again at the poll's pace.
    ws.onerror = () => retry(fast ? FAST_POLL_MS : CHROMIUM_POLL_MS);
    // A session that was attached closes when Chromium goes away (a restart the create asked for
    // starts the next one at once): look for it again at the poll's pace, as on a first start. One
    // that opened and never attached (Chromium refused the attach) waits a second before it tries again.
    ws.onclose = () => {
      log('the injector session closed; opening it again');
      // Part 12: a session that was on Chromium closes when it goes away: the next one may be found fast again.
      if (injector.ok) fastUntil = performance.now() + FAST_WINDOW_MS;
      retry(injector.ok || LIVE ? CHROMIUM_POLL_MS : 1000);
    };
    ws.onmessage = (m) => {
      let msg; try { msg = JSON.parse(m.data); } catch { return; }
      if (msg.id) { const r = pending.get(msg.id); if (r) { pending.delete(msg.id); r(msg.error ? null : msg.result); } return; }
      if (msg.method === 'Fetch.requestPaused') { admit(ws, msg.params); return; }
      if (msg.method === 'Target.attachedToTarget') {
        if (!f && !LIVE) return;
        const p = msg.params, id = p.targetInfo.targetId, t = preparation(id);
        t.seen = true;
        t.type = p.targetInfo.type;
        // A window a saved login's page opens: the login component's alone to let go (part 2).
        if (loginWindow(p.targetInfo)) { send(ws, 'Target.detachFromTarget', { sessionId: p.sessionId }, msg.sessionId).then(t.end, t.end); return; }
        // A tab opened apart from its opener (window.open with noopener, a target=_blank link): it
        // has no renderer until its navigation runs, and the hold keeps that from running, so
        // nothing for its renderer is answered while it is held (2 s, PREPARE_WAIT_MS, each). It
        // goes at once (what is sent reaches its renderer before its first document), and its
        // first request is paused for its client hints.
        const apart = !!(f && p.waitingForDebugger && t.type === 'page' && p.targetInfo.openerId && p.targetInfo.canAccessOpener === false);
        const h = apart && holdDocuments();
        if (h) { firsts.set(id, h.end); setTimeout(() => expire(id), 2 * PREPARE_WAIT_MS); }
        (h ? h.on : Promise.resolve()).then(() => prepare(ws, f, p, msg.sessionId, v.path, apart)).then(t.end, t.end);
        return;
      }
      if (msg.method === 'Target.detachedFromTarget') {
        for (const [t, ses] of pageSessions) if (ses === msg.params.sessionId) pageSessions.delete(t);
        prepSessions.delete(msg.params.sessionId);
        if (msg.params.targetId) { injector.targets.delete(msg.params.targetId); fresh.delete(msg.params.targetId); expire(msg.params.targetId); }
      } else if (msg.method === 'Page.frameNavigated' && msg.params && msg.params.frame && !msg.params.frame.parentId && msg.params.frame.url !== 'about:blank') {
        // A tab apart whose first document came with no request (data:, a service worker's).
        expire(msg.params.frame.id);
      }
      if (DL && !msg.sessionId && /^Browser\.download/.test(msg.method)) onDownload(msg.method, msg.params || {});
      if (solver && solver.event) solver.event(msg);
    };
    ws.onopen = async () => {
      if (over) return;
      injector.ws = ws;
      // Before the fingerprint's attach, so no client is let through before either is in place.
      if (DL) {
        try { fs.mkdirSync(DL, { recursive: true }); } catch (e) { log('downloads:', e.message); }
        // Chromium puts the default context back to its own behavior when ANY client that set one
        // disconnects (every Playwright connectOverCDP, a restricted client's pinned call): set again then.
        injector.dl = () => send(ws, 'Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: DL, eventsEnabled: true });
        dlSend = (m, p) => send(ws, m, p);
        if (!await injector.dl()) log('downloads: Chromium refused the download directory');
        if (over) return;
      }
      if (f || LIVE) {
        const r = await send(ws, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
        if (over) return;
        if (!r) { ws.close(); return; }
      }
      clearTimeout(guard);
      // Documents are held for a page only while this session prepares pages (a fingerprint): a
      // session open for downloads alone, or a live image's before its release, prepares none, and
      // a held document would only wait out PREPARE_WAIT_MS (part 2, holdDocuments).
      if (f) injector.call = (method, params) => send(ws, method, params);
      // The targets there already (the start page) are prepared before any client is let in.
      await Promise.race([Promise.all([...injector.targets.values()].map((t) => t.p)), sleep(INJECTOR_WAIT_MS)]);
      if (over) return;
      if (LIVE && !released()) {
        // A live image's builder, or a copy of it until its supervisor releases it.
        imageBrowser = v.path;
        log(`injector attached (${v.product}); live image held until its release`);
        while (!released()) { await sleep(LIVE_POLL_MS); if (ws.readyState !== 1) return; }
      }
      if (LIVE && !f) {
        fp = loadFp();
        if (fp) { f = matchVersion(fp, v.product); meta = f.uaMetadata; uaNow = f.userAgent; scripts = scriptsFor(fp); injector.call = (method, params) => send(ws, method, params); }
        else log('live image released with no fingerprint');
      }
      if (LIVE && !liveDone) {
        const mode = liveMode();
        // Being replaced by a Chromium with the browser's own switches: this one takes no client.
        if (mode !== 'live') { if (v.path === imageBrowser) { log(`live image: ${mode || 'no mode'}; waiting for the new Chromium`); return; } markApplied(); }
        else {
          if (f && !await liveApply(f)) return;
          markApplied();
        }
      }
      // A warm-pool claim's viewport (REFIT_FILE below): the fingerprint the claim wrote, its window on
      // every page window that still has the old one, and on every later window (prepare, `refitted`).
      // A window of another size (one a client set) is left alone. Null: nothing to apply.
      injector.refit = async () => {
        const next = loadFp();
        if (!next || !f || ws.readyState !== 1) return null;
        const was = f.window;
        fp = next; f = matchVersion(next, v.product); meta = f.uaMetadata; uaNow = f.userAgent; scripts = scriptsFor(next);
        refitted = was;
        const want = { left: 0, top: f.workArea.top, width: f.window.width, height: f.window.height };
        let n = 0;
        for (const t of ((await send(ws, 'Target.getTargets')) || {}).targetInfos || []) {
          if (t.type !== 'page') continue;
          const w = await send(ws, 'Browser.getWindowForTarget', { targetId: t.targetId });
          const b = w && w.bounds;
          if (!b || b.width !== was.width || b.height !== was.height) continue;
          if (b.width === want.width && b.height === want.height) continue;
          if (!await send(ws, 'Browser.setWindowBounds', { windowId: w.windowId, bounds: want })) return null;
          n++;
        }
        return { n, window: f.window };
      };
      // A person's window (part 10): one tab's window sized so its page reads the person's area.
      injector.send = (method, params, sessionId) => send(ws, method, params, sessionId);
      injector.fit = async (r) => {
        const ask = { width: Number(r.width), height: Number(r.height) };
        const pair = (x, d) => (Array.isArray(x) && x.length === 2 && x.every((n) => Number.isInteger(n) && n > 0) ? x : d);
        if (!(Number.isInteger(ask.width) && ask.width > 0 && Number.isInteger(ask.height) && ask.height > 0) || typeof r.target !== 'string') throw new Error('not a tab and a size');
        // One handoff at a time is a browser's: another one's windows are over (its end did not reach this proxy),
        // and back first, ended ones still owed included: this fit keeps their original bounds, not their fitted
        // ones, and none of theirs goes back over it later. One that cannot go back refuses this fit.
        for (const [id, other] of fits) if (id !== r.handoff && (!other.closed || other.windows.size || other.lost)) await restoreFit(id);
        const known = fits.get(r.handoff);
        if (known && known.closed) throw new Error(`handoff ${r.handoff} has ended`);
        const remains = (known && known.deadline !== null ? known.deadline : Number(r.deadline)) - Date.now();
        if (!(remains > FIT_EARLY_MS)) throw new Error(`handoff ${r.handoff} ends in ${Math.max(0, Math.round(remains || 0))} ms`);
        if (ws.readyState !== 1) throw new Error('no session on the browser');
        const win = await send(ws, 'Browser.getWindowForTarget', { targetId: r.target });
        const b = win && win.bounds;
        if (!b) throw new Error(`no window for tab ${r.target}`);
        if (b.windowState && b.windowState !== 'normal') throw new Error(`the window is ${b.windowState}`);
        // The work area a page reads (screen.avail*), else the fingerprint's.
        const si = await send(ws, 'Emulation.getScreenInfos');
        const s0 = si && si.screenInfos && si.screenInfos[0];
        const avail = s0 ? { left: s0.availLeft || 0, top: s0.availTop || 0, width: s0.availWidth, height: s0.availHeight }
          : f ? { left: 0, top: f.workArea.top, width: f.screen.width, height: f.screen.height - f.workArea.top - f.workArea.bottom } : null;
        if (!avail || !(avail.width > 0 && avail.height > 0)) throw new Error('no screen to fit in');
        const was = await pageSize(r.target);
        if (!was) throw new Error(`tab ${r.target} did not say its size`);
        const frame = { width: b.width - was[0], height: b.height - was[1] };
        const vp = fitViewport(ask, frame, avail, pair(r.min, [800, 600]), pair(r.max, [1920, 1080]));
        const want = { width: vp.width + frame.width, height: vp.height + frame.height };
        const st = fitState(r.handoff, Number(r.deadline));
        const first = !st.windows.has(win.windowId);
        // Kept before the window moves: a proxy that dies mid-resize still knows what to put back.
        if (first) {
          if (!windowBounds(b)) throw new Error('Chromium did not say the window\'s bounds');
          st.windows.set(win.windowId, { left: b.left, top: b.top, width: b.width, height: b.height });
          // A window whose bounds are not on disk does not move: a proxy started again would not owe it.
          if (!saveFits()) { st.windows.delete(win.windowId); throw new Error('the window\'s bounds could not be kept'); }
        }
        // Where it is, unless the new size would leave the work area.
        const left = Math.max(avail.left, Math.min(b.left, avail.left + avail.width - want.width));
        const top = Math.max(avail.top, Math.min(b.top, avail.top + avail.height - want.height));
        const moves = want.width !== b.width || want.height !== b.height || left !== b.left || top !== b.top;
        if (moves && !await send(ws, 'Browser.setWindowBounds', { windowId: win.windowId, bounds: { left, top, ...want } })) {
          if (first) { st.windows.delete(win.windowId); saveFits(); }
          throw new Error('Chromium refused the window\'s bounds');
        }
        // The page reads its new size once its renderer has the resize.
        let now = was;
        for (const end = Date.now() + FIT_SETTLE_MS; moves && Date.now() < end; await sleep(20)) {
          now = (await pageSize(r.target)) || now;
          if (now[0] === vp.width && now[1] === vp.height) break;
        }
        // A viewport that did not follow its window is a client's (Emulation.setDeviceMetricsOverride): no fit.
        if (moves && (now[0] !== vp.width || now[1] !== vp.height) && now[0] === was[0] && now[1] === was[1]) {
          if (first && await send(ws, 'Browser.setWindowBounds', { windowId: win.windowId, bounds: st.windows.get(win.windowId) })) { st.windows.delete(win.windowId); saveFits(); }
          throw new Error(`tab ${r.target}'s viewport does not follow its window (a client's emulated viewport)`);
        }
        return { viewport: now, window: want };
      };
      // The platform switched while the browser runs (PERSONA_FILE above): the fingerprint root wrote, on every
      // session prepared, for its next document. Nothing of a document already loaded changes (the agent loads it again).
      injector.repersona = async () => {
        const next = loadFp();
        if (!next || !f || ws.readyState !== 1) return null;
        fp = next; f = matchVersion(next, v.product); meta = f.uaMetadata; uaNow = f.userAgent; scripts = scriptsFor(next);
        const ua = { userAgent: f.userAgent, platform: f.navigatorPlatform, userAgentMetadata: f.uaMetadata };
        const { page: pageScript } = scripts[consoleEvents() ? 1 : 0];
        let n = 0;
        for (const [ses, x] of [...prepSessions]) {
          const q = (method, params) => send(ws, method, params, ses);
          // A worker that runs: its requests from now on (its navigator is the one it started with).
          if (x.type !== 'page' && x.type !== 'iframe') { if (!await q('Network.setUserAgentOverride', ua)) prepSessions.delete(ses); else n++; continue; }
          if (!await q('Emulation.setUserAgentOverride', ua)) { prepSessions.delete(ses); continue; }
          if (x.script) await q('Page.removeScriptToEvaluateOnNewDocument', { identifier: x.script });
          const r = await q('Page.addScriptToEvaluateOnNewDocument', { source: pageScript });
          prepSessions.set(ses, { type: x.type, script: r && r.identifier });
          n++;
        }
        return { platform: f.platform, n };
      };
      log(`injector attached (${v.product})`);
      // Not a live image's proxy: it ran from its builder on, so its numbers would be the builder's.
      if (!startTiming.logged && !LIVE) {
        startTiming.logged = true;
        console.log(`[cdp-proxy] timing boot=${PRESTARTED ? 'prestart' : `${Math.round(T0)}ms`} listen=${startTiming.listen ?? '-'}ms injector=${Math.round(performance.now() - T0)}ms`);
      }
      // Part 12: the browser target this session is on, for a client let in while it stays (retry clears it).
      injector.path = v.path;
      markReady();
    };
  })().catch((e) => { log('injector:', e.message); retry(); });

  // The tabs opened apart from their openers whose first request is still to come: its pause's end.
  // An entry ends with that request, the tab's first commit, the tab, or after PREPARE_WAIT_MS twice.
  const firsts = new Map();
  const expire = (id) => { const end = firsts.get(id); if (end) { firsts.delete(id); end(); } };
  // With and without the console guard (only for a browser created with console_events).
  const scriptsFor = (x) => [false, true].map((guard) => ({ page: scriptFor(x, false, guard), worker: scriptFor(x, true, guard) }));
  let scripts = fp ? scriptsFor(fp) : null;
  /** The injector's session on each page it prepared, by target: liveApply reads its first tab there. */
  const pageSessions = new Map();
  /** Every session prepared (page, frame, worker): its type and its init script's identifier (repersona). */
  const prepSessions = new Map();

  /** A page's [innerWidth, innerHeight], read in a world of the proxy's own (FIT_WORLD) through the session
   *  the injector holds on it; null when it does not answer. A browser whose injector prepares no page (no
   *  fingerprint) gets a session attached for the read. One that prepares pages holds a session on each:
   *  a second one would be prepared again (Target.attachedToTarget), its init script run twice. */
  async function pageSize(targetId) {
    const ws = injector.ws;
    if (!ws) return null;
    let ses = pageSessions.get(targetId), own = false;
    if (!ses && (injector.call || LIVE)) return null;
    if (!ses) {
      const a = await Promise.race([send(ws, 'Target.attachToTarget', { targetId, flatten: true }), sleep(FIT_READ_MS).then(() => null)]);
      ses = a && a.sessionId;
      own = !!ses;
    }
    if (!ses) return null;
    try {
      const read = (async () => {
        const w = await send(ws, 'Page.createIsolatedWorld', { frameId: targetId, worldName: FIT_WORLD }, ses);
        const v = w && await send(ws, 'Runtime.evaluate', { contextId: w.executionContextId, expression: '[innerWidth, innerHeight]', returnByValue: true }, ses);
        const x = v && v.result && v.result.value;
        return Array.isArray(x) && x.length === 2 && x.every((n) => Number.isInteger(n) && n > 0) ? x : null;
      })();
      return await Promise.race([read, sleep(FIT_READ_MS).then(() => null)]);
    } finally {
      if (own) send(ws, 'Target.detachFromTarget', { sessionId: ses });
    }
  }

  /**
   * A live image's identity, on the Chromium it resumed (the header above): what the launch
   * switches would have set. The screen and its work area (Emulation.updateScreen: screen.*,
   * avail*, the device-width media query), then the first tab, made now so its renderer starts
   * after the supervisor killed the image's and pointed /etc/localtime at the browser's zone;
   * every page of the image is closed. The window gets the fingerprint's size and place
   * (Browser.setWindowBounds, a real resize). Last, the tab must read the browser's zone; when
   * it does not, Chromium is closed and the supervisor starts it again with TZ set. False then,
   * or when no tab could be made (the same restart).
   */
  async function liveApply(x) {
    const t0 = Date.now(), ws = injector.ws, q = (method, params, sessionId) => send(ws, method, params, sessionId);
    const restart = async (why) => { log(`live image: ${why}; restarting Chromium`); await q('Browser.close'); ws.close(); return false; };
    // Each step that fails is a restart: a browser never goes out with the image's screen or window.
    const si = await q('Emulation.getScreenInfos');
    const s = si && si.screenInfos && si.screenInfos[0];
    if (!s) return restart('no screen info');
    if (s.width !== x.screen.width || s.height !== x.screen.height || s.availTop !== x.workArea.top
      || s.availHeight !== x.screen.height - x.workArea.top - x.workArea.bottom) {
      const u = await q('Emulation.updateScreen', { screenId: s.id, width: x.screen.width, height: x.screen.height,
        workAreaInsets: { top: x.workArea.top, bottom: x.workArea.bottom } });
      if (!u) return restart('the screen could not be set');
    }
    // The first tab only once Chromium has seen the killed renderers go (image.ts KILL_RESEEDED):
    // made before, it can land in the dead spare renderer and never load.
    let killed = [];
    try { killed = require('fs').readFileSync(LIVE_KILLED, 'utf8').split('\n').map(Number).filter(Boolean); } catch { /* none */ }
    for (const end = Date.now() + LIVE_DEATHS_MS; killed.length;) {
      const pi = await q('SystemInfo.getProcessInfo');
      const left = pi ? (pi.processInfo || []).filter((p) => killed.includes(p.id)).length : 0;
      if (!left) break;
      if (Date.now() >= end) { log(`live image: Chromium still lists ${left} of the processes killed at the restore after ${LIVE_DEATHS_MS} ms; making the first tab`); break; }
      await sleep(CHROMIUM_POLL_MS);
    }
    const before = ((await q('Target.getTargets'))?.targetInfos || []).filter((t) => t.type === 'page');
    const tab = await q('Target.createTarget', { url: 'about:blank' });
    if (!tab || !tab.targetId) return restart('no first tab');
    for (const p of before) q('Target.closeTarget', { targetId: p.targetId });
    // prepare sized the tab's window before it ran; it is set here only when it was not (sized
    // again to the same bounds, the tab stopped answering 1 time in 7, CfT 159 locally).
    const win = await q('Browser.getWindowForTarget', { targetId: tab.targetId });
    const wb = win && win.bounds, want = { left: 0, top: x.workArea.top, width: x.window.width, height: x.window.height };
    const sized = wb && wb.left === want.left && wb.top === want.top && wb.width === want.width && wb.height === want.height;
    const bounds = sized || (win && await q('Browser.setWindowBounds', { windowId: win.windowId, bounds: want }));
    if (!bounds) return restart('the window could not be sized');
    // Read in the tab through the session the injector already holds on it (auto-attached, prepared
    // and released): a second session attached for the read hung it 1 time in 5 under load (CfT 159
    // locally). Bounded: a tab that does not answer is a restart, never a client held for good.
    const ses = pageSessions.get(tab.targetId);
    const zone = ses && await Promise.race([q('Runtime.evaluate', { returnByValue: true, expression: `(() => { const w = ${JSON.stringify(x.timezone)}; let c = w;
      try { c = new Intl.DateTimeFormat('en-US', { timeZone: w }).resolvedOptions().timeZone; } catch {}
      return [Intl.DateTimeFormat().resolvedOptions().timeZone, c]; })()` }, ses), sleep(LIVE_READ_MS).then(() => null)]);
    if (!zone) return restart(`the first tab did not answer the zone read in ${LIVE_READ_MS} ms`);
    const got = zone && zone.result && zone.result.value;
    if (!Array.isArray(got) || got[0] !== got[1]) return restart(`the first tab reads the zone ${JSON.stringify(got && got[0])}, not ${JSON.stringify(x.timezone)}`);
    log(`live image: identity applied in ${Date.now() - t0} ms (zone ${got[0]}, screen ${x.screen.width}x${x.screen.height}, window ${x.window.width}x${x.window.height})`);
    return true;
  }

  /** Everything for one target, sent in one go (a session runs its commands in order), the
   *  release last. A command a target type does not have answers an error, which is ignored. */
  function prepare(ws, f, { sessionId: s, targetInfo: t, waitingForDebugger }, parent, browser, apart) {
    const q = (method, params) => send(ws, method, params, s);
    if (t.type === 'page') pageSessions.set(t.targetId, s);
    // A live image before its release: nothing of a browser's own yet.
    if (!f) { if (waitingForDebugger) q('Runtime.runIfWaitingForDebugger').catch(() => {}); return Promise.resolve(); }
    const ua = { userAgent: f.userAgent, platform: f.navigatorPlatform, userAgentMetadata: f.uaMetadata };
    const all = [], { page: pageScript, worker: workerScript } = scripts[consoleEvents() ? 1 : 0];
    // A live image's Chromium gives every new window its builder's size (its --window-size): a new
    // tab in a new window, a new browser context's page, the page the keeper reopens, a popup
    // opened with no size. Such a window gets the fingerprint's size and place before its page
    // runs, as a Chromium started with the browser's own --window-size would have made it. A
    // window of any other size (a popup that asked for one, one the client set) is left alone.
    // After a warm-pool claim's viewport (injector.refit) the same holds for any Chromium: a new window
    // of its start's size (--window-size, BUILDER_WINDOW) or of the window before the claim gets the claim's.
    // A proxy started again after that claim (its watch, a crash) has no `refitted`, but the fingerprint it
    // reads (FP_FILE, which the claim rewrote) names a window other than its Chromium's start size: that is
    // enough to size a new window of the start size, as before the restart.
    const resize = (LIVE || refitted || f.window.width !== BUILDER_WINDOW[0] || f.window.height !== BUILDER_WINDOW[1]) && t.type === 'page' ? (async () => {
      const w = await send(ws, 'Browser.getWindowForTarget', { targetId: t.targetId });
      const b = w && w.bounds;
      const startSized = b && b.width === BUILDER_WINDOW[0] && b.height === BUILDER_WINDOW[1];
      const wasSized = b && refitted && b.width === refitted.width && b.height === refitted.height;
      if (!startSized && !wasSized) return;
      if (b.width === f.window.width && b.height === f.window.height && b.left === 0 && b.top === f.workArea.top) return;
      await send(ws, 'Browser.setWindowBounds', { windowId: w.windowId, bounds: { left: 0, top: f.workArea.top, width: f.window.width, height: f.window.height } });
    })() : null;
    if (t.type === 'page' || t.type === 'iframe') {
      all.push(
        q('Emulation.setUserAgentOverride', ua),
        q('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: f.hardwareConcurrency }),
        q('Emulation.setLocaleOverride', { locale: f.languages[0] }),
        // The script needs the Page domain on in this session; it sends this session page events only.
        q('Page.enable'),
        q('Page.addScriptToEvaluateOnNewDocument', { source: pageScript, runImmediately: true }).then((r) => {
          if (r && r.identifier) prepSessions.set(s, { type: t.type, script: r.identifier });
          return r;
        }),
        // This target's own children: its out-of-process frames and its workers.
        q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      );
      // Reduced motion (part 11): this session's value is the page's, as no client's reaches Chromium.
      if (reducedMotion()) all.push(q('Emulation.setEmulatedMedia', { features: [REDUCED_MOTION] }));
      // The start page: there before this session (not held for it), the first page of a new Chromium.
      if (HUMAN && t.type === 'page' && !waitingForDebugger && focusedOn !== browser) { focusedOn = browser; all.push(q('Page.bringToFront')); }
    } else if (t.type === 'worker' || t.type === 'shared_worker' || t.type === 'service_worker') {
      prepSessions.set(s, { type: t.type, script: null });
      all.push(
        q('Network.setUserAgentOverride', ua),
        q('Emulation.setHardwareConcurrencyOverride', { hardwareConcurrency: f.hardwareConcurrency }),
        // The worker's host for stealth.cjs (navigator.connection): its URL's, as in Chromium; a blob
        // or data worker has none.
        q('Runtime.evaluate', { expression: `${workerScript.slice(0, -2)}, ${JSON.stringify(/^https?:\/\//.test(t.url) ? new URL(t.url).hostname : '')});`, silent: true }),
        // A worker's own workers (a dedicated worker may start more): held for this session too.
        q('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }),
      );
    }
    if (t.type === 'iframe') captchaSolver()?.watch({ send: (m, p, x) => send(ws, m, p, x), page: parent, frame: s, target: t, log }).catch(() => {});
    // Chromium lets a held target go as soon as it reads the release, with a command for its
    // renderer still on its way: so the release goes once everything before it is answered (or
    // after PREPARE_WAIT_MS: a target is never held for good), a live image's window sized first.
    // A tab apart goes at once (above).
    const release = () => (resize ? resize.then(() => q('Runtime.runIfWaitingForDebugger')) : q('Runtime.runIfWaitingForDebugger'));
    if (waitingForDebugger && apart) all.push(release());
    else if (resize) all.push(resize);
    let answered = false;
    const done = Promise.race([Promise.all(all).catch(() => {}).then(() => { answered = true; }), sleep(PREPARE_WAIT_MS)]).then(() => {
      // A tab apart has no renderer to answer until its first answer comes: no news then.
      if (!answered && !apart) log(`warn: ${t.type} ${t.targetId} not prepared in ${PREPARE_WAIT_MS} ms; let go without all its answers`);
    });
    return waitingForDebugger && !apart ? done.then(() => q('Runtime.runIfWaitingForDebugger')) : done;
  }

  /** A document request paused at the browser (holdDocuments): it goes on once its page is
   *  prepared, or after PREPARE_WAIT_MS. A frame the session has not attached is a page whose
   *  attach is on its way (Chromium tells the session of a page made with a URL after its request
   *  starts) or a page's own frame, which goes at once. A tab apart from its opener goes at once:
   *  it is prepared only once this has gone. Only a new tab's own first request (a tab apart's, or
   *  a page made with a URL: one paused before its page was attached, or the one the relay saw
   *  created) gets the fingerprint's client hints; any other goes on as it came, a client's own
   *  override of them kept. */
  async function admit(ws, { requestId, frameId, request }) {
    injector.admitting++;
    const first = firsts.get(frameId);
    if (first) firsts.delete(frameId);
    const t = injector.targets.get(frameId), unseen = !t || !t.seen;
    const page = first ? true : !unseen ? t.type === 'page'
      : (await send(ws, 'Target.getTargetInfo', { targetId: frameId }))?.targetInfo?.type === 'page';
    if (page && !first) await prepared(frameId);
    const own = page && (first || unseen || fresh.has(frameId));
    if (own) fresh.delete(frameId);
    const headers = own && hinted(request && request.headers, meta, uaNow);
    send(ws, 'Fetch.continueRequest', headers ? { requestId, headers } : { requestId });
    if (first) first();
    if (injector.ws !== ws) return;
    injector.admitting--;
    unpause();
  }
}

// solve_captchas (guest/captcha-solver.cjs): the create writes the solver beside the launch
// settings, and every out-of-process frame is offered to it, and every event of the injector's
// session passed on (it counts the navigations of the frame it works on). Without the file, nothing. It is
// looked for each second through the proxy's first 15 minutes too, so it loads within a second of
// the create writing it, and the create proves it from the log line (image.ts
// captchaSolverInstallCmd); one that does not load says so there, and the create fails.
const SOLVER_FILE = process.env.PT_CAPTCHA_SOLVER_FILE || '/var/lib/pt-browser-launch/captcha-solver.cjs';
let solver;
function captchaSolver() {
  if (!solver && require('fs').existsSync(SOLVER_FILE)) {
    try { solver = require(SOLVER_FILE); log('the CAPTCHA solver is loaded'); } catch (e) { log('the CAPTCHA solver does not load:', e.message); solver = { watch: async () => {} }; }
  }
  return solver;
}
// From here, not process.uptime(): a prestarted proxy's uptime counts from the builder's start.
const solverPollFrom = performance.now();
const solverPoll = setInterval(() => { if (captchaSolver() || performance.now() - solverPollFrom > 900e3) clearInterval(solverPoll); }, 1000);

// ── a page, always (part 5) ─────────────────────────────────────────────────

// The page targets discovery has reported and Chromium has not destroyed; `fails`, the session's
// tries that failed in a row.
const keeper = { pages: new Set(), timer: 0, opening: false, fails: 0 };

function startKeeper() {
  const pages = keeper.pages;
  let ws = null, over = false;
  // Whatever ends this session starts the next one, once: no Chromium yet, the session closing, or
  // a handshake that fails. Node 22 fires only `error` for a refused or broken handshake (no
  // `close`), so a keeper that waited for `close` never came back, and the browser kept no page
  // from then on. A socket that fails can fire both; only the first starts a try. Tries that fail
  // in a row wait CHROMIUM_POLL_MS, then twice as long each time, up to KEEP_RETRY_MAX_MS; a
  // session whose discovery is answered starts the count again.
  const retry = (ms) => {
    if (over) return;
    over = true; ws = null; pages.clear(); clearTimeout(keeper.timer);
    setTimeout(startKeeper, ms ?? Math.min(KEEP_RETRY_MAX_MS, CHROMIUM_POLL_MS * 2 ** keeper.fails++));
  };
  (async () => {
    const path = await browserPath();
    if (!path) return retry(CHROMIUM_POLL_MS);
    const sock = ws = new WebSocket(`ws://127.0.0.1:${CHROMIUM_PORT}${path}`);
    let id = 0;
    const pending = new Map();
    const call = (method, params) => new Promise((resolve) => {
      if (sock.readyState !== 1) return resolve();
      pending.set(++id, resolve);
      sock.send(JSON.stringify({ id, method, params }));
    });
    // No page: wait KEEP_PAGE_MS (a client may be opening one), then open about:blank, one at a time.
    // Discovery replays the targets that exist in one burst, so a page among them clears the wait.
    const check = () => {
      clearTimeout(keeper.timer);
      keeper.timer = !pages.size && setTimeout(async () => {
        // A live image holds no page until its release; its first tab is the injector's (liveApply),
        // and the image's Chromium that the supervisor is replacing gets none.
        if (pages.size || keeper.opening || ws !== sock || !released() || (LIVE && path === imageBrowser && liveMode() !== 'live')) return;
        keeper.opening = true;
        await call('Target.createTarget', { url: 'about:blank' });
        keeper.opening = false;
        log('no page: opened one');
      }, KEEP_PAGE_MS);
    };
    const end = () => { for (const r of pending.values()) r(); pending.clear(); if (ws === sock) retry(); };
    sock.onerror = end;
    sock.onclose = end;
    sock.onmessage = (m) => {
      const msg = JSON.parse(m.data), p = msg.params || {}, t = p.targetInfo || {};
      if (msg.id) { const r = pending.get(msg.id); pending.delete(msg.id); return r?.(msg.result); }
      if (msg.method === 'Target.targetDestroyed') pages.delete(p.targetId);
      else if (t.type === 'page' && /^Target\.target(Created|InfoChanged)$/.test(msg.method)) pages.add(t.targetId);
      else return;
      check();
    };
    sock.onopen = async () => {
      // A session closed before discovery answered is retried by its close, not used.
      if (await call('Target.setDiscoverTargets', { discover: true }) && ws === sock) { keeper.fails = 0; check(); }
      else sock.close();
    };
  })().catch(() => retry());
}

// ── the client's Runtime domain, hidden (part 4) ────────────────────────────

/** The targets whose Runtime.enable the proxy answers. */
const HIDDEN = /^(page|iframe|worker|shared_worker|service_worker)$/;
/**
 * Camouflage wave 4 (PT_BROWSER_CAMO=4, browsers.camo_wave4): a client library's own names out of
 * the code it has a page run, where a page reads them in a stack. Playwright evaluates through a
 * class it names UtilityScript, so an error made under a page.evaluate (a getter the page hooked,
 * a native that throws) has a frame "at UtilityScript.evaluate"; Puppeteer gives every script it
 * runs a //# sourceURL=pptr:... (older ones __puppeteer_evaluation_script__, and Playwright's
 * __playwright_evaluation_script__). rebrowser's bot detector names the library from either
 * (sourceUrlLeak, and its native-tampering check's automationFrameIn). So the class gets a name
 * of this proxy's (random per proxy: no constant for a page to look for) and those script URLs
 * go: such a frame then reads "<anonymous>", as one a DevTools console evaluates does. Only in
 * the code a client sends to run (Runtime.evaluate, callFunctionOn, compileScript and
 * Page.addScriptToEvaluateOnNewDocument); every name is changed the same way in every message,
 * so the code runs as sent. Off (wave 3, none): every message as it came.
 */
const CLIENT_NAMES = /UtilityScript|pptr:|__puppeteer_evaluation_script__|__playwright_evaluation_script__/;
const RUNS_CODE = /"method"\s*:\s*"(?:Runtime\.(?:evaluate|callFunctionOn|compileScript)|Page\.addScriptToEvaluateOnNewDocument)"/;
// From the kernel's pool, which the host reseeds on every restore (clone hygiene), not node's: a
// proxy started before the template's image was taken (prestart) carries the same generator state
// in every browser made from the image.
const CLASS_NAME = 'U' + (() => {
  const b = Buffer.alloc(5), fd = fs.openSync('/dev/urandom', 'r');
  try { fs.readSync(fd, b, 0, 5, null); } finally { fs.closeSync(fd); }
  return b.toString('hex');
})();
const camoWave4 = () => process.env.PT_BROWSER_CAMO === '4';
/** The message with the client's names out (CLIENT_NAMES), or null when it has none. `method`: the command's,
 *  when headMethod found it (a command that runs no code is then not read), or null. */
function clientNames(text, method = null) {
  if (method !== null ? !CODE_METHODS.has(method) || !CLIENT_NAMES.test(text) : !CLIENT_NAMES.test(text) || !RUNS_CODE.test(text)) return null;
  return text.replace(/\bUtilityScript\b/g, CLASS_NAME)
    .replace(/\/\/[#@] sourceURL=(?:pptr:[^"\\\s]*|__puppeteer_evaluation_script__|__playwright_evaluation_script__)/g, '');
}
/** The world a frame's document is read through while the client has named none of its own. */
const WORLD = '__pt_world__';
/** Ids of the proxy's own commands on a client's connection: far above any client's count, and
 *  matched with their session, so a client's own id in this range is never taken for one. */
const FIRST_ID = 2e9, LAST_ID = 2 ** 31 - 1;
/** A message over these closes the connection with 1009 (too big), the client told why: the relay
 *  holds each message whole. From the client, the restricted filter's own cap (cdp-filter.cjs
 *  MAX_CLIENT_MESSAGE); from Chromium, what the edge relays to a client (128 MiB), so a message the
 *  edge would refuse is not held in full first. PT_PROXY_MAX_MESSAGE_DOWN: tests set it lower. */
const MAX_MESSAGE = 256 * 1024 * 1024;
/** Part 9, read at each client: the create's env (a guest restored from the template's image exports
 *  it before this starts: image.ts CAPTURE_HOLD), or for a live image, whose proxy runs with the
 *  builder's env, the create's options the supervisor wrote at the release (liveOpts). */
const actionSpeed = () => process.env.PT_BROWSER_ACTION_SPEED === '1' || (LIVE && liveOpts().PT_BROWSER_ACTION_SPEED === '1');
/** Part 9: a PNG capture that names no optimizeForSpeed gets it; null when nothing is to change. */
function fastShot(m) {
  if (!m || m.method !== 'Page.captureScreenshot') return null;
  const q = m.params && typeof m.params === 'object' ? m.params : {};
  if (q.optimizeForSpeed !== undefined || (q.format !== undefined && q.format !== 'png')) return null;
  return { ...m, params: { ...q, optimizeForSpeed: true } };
}
/** Part 11, read at each client and each target prepared: the create's env, or a live image's live-opts. */
const reducedMotion = () => process.env.PT_BROWSER_REDUCED_MOTION === '1' || (LIVE && liveOpts().PT_BROWSER_REDUCED_MOTION === '1');
const REDUCED_MOTION = { name: 'prefers-reduced-motion', value: 'reduce' };
/** The client commands the relay reads (JSON.parse) whatever their text, by method: it answers or changes them. */
const READ_METHODS = new Set(['Runtime.enable', 'Runtime.disable', 'Runtime.addBinding', 'Runtime.removeBinding',
  'Page.createIsolatedWorld', 'Page.addScriptToEvaluateOnNewDocument', 'Target.createTarget']);
/** The commands that run a client's code (RUNS_CODE): camouflage wave 4 renames in those, and Playwright's
 *  setContent tag (SET_CONTENT) comes in those it names. */
const CODE_METHODS = new Set(['Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.compileScript', 'Page.addScriptToEvaluateOnNewDocument']);
/** The method of a client's command when the command starts with it ({"method":..} or {"id":N,"method":..}:
 *  Playwright, Puppeteer and the CDP libraries all send it there), or null, and the command is then read in
 *  full as before. JSON keeps a string's quotes escaped, so what this finds is the command's own key. */
const HEAD_METHOD = /^\{\s*(?:"id"\s*:\s*-?\d+\s*,\s*)?"method"\s*:\s*"([A-Za-z]+\.[A-Za-z]+)"\s*[,}]/;
function headMethod(text) {
  const m = HEAD_METHOD.exec(text.length > 128 ? text.slice(0, 128) : text);
  return m ? m[1] : null;
}
const MAX_MESSAGE_DOWN = Number(process.env.PT_PROXY_MAX_MESSAGE_DOWN) || 128 * 1024 * 1024;
const TOO_BIG = Buffer.from([0x88, 0x02, 0x03, 0xf1]);
/** The force a mouse button press carries (part 6): what Chromium gives a mouse that reports none. */
const MOUSE_FORCE = 0.5;
/** What Playwright's setContent logs, from its utility world, right after document.open(), and
 *  waits for as a console message before it waits for the load (its frames.ts setContent): a tag
 *  it makes for the call and passes in the call's argument, beside the html. Two framings of that
 *  argument (setContentTags), the same tag in each:
 *    - up to 1.65, a value of Runtime.callFunctionOn's arguments (params.arguments[5].value, as
 *      {o: [{k: 'html', v: ...}, {k: 'tag', v: '<tag>'}]}): a string of its own (SET_CONTENT_VALUE);
 *    - from 1.66, written into the code itself: functionDeclaration is
 *      `(utilityScript, ...handles) => utilityScript.evaluate(true, true, "<fn>", [["o","html",...,"tag","<tag>"]], handles)`
 *      and arguments only the utility script's object, so the tag is a string literal in the code
 *      (SET_CONTENT_LITERAL), whose quotes the command's JSON escapes (\"<tag>\"). */
const SET_CONTENT_VALUE = /^--playwright--set--content--[\w-]{1,128}--$/;
/** A whole literal: its opening quote is not an escaped one (\"), which only a quote inside another
 *  string is; the closing one follows the tag's last '-', so it is the literal's own. */
const SET_CONTENT_LITERAL = /(?<!\\)"(--playwright--set--content--[\w-]{1,128}--)"/g;
/** The setContent tags a Runtime.callFunctionOn or evaluate carries (q: its params, parsed), in the
 *  order they come: whole string literals of its code, then whole string values of its arguments
 *  (at most 12 levels deep: Playwright's tag is 5 down). A tag-shaped string inside the html is not
 *  one (in the literal its quotes are escaped; the value is the whole html); html that is nothing
 *  but a tag-shaped string is, and the client hears a debug message it did not register, which
 *  Playwright passes on as a console message. At most the last 8: in both framings the tag comes
 *  after the html. */
function setContentTags(q) {
  const tags = new Set();
  for (const code of [q.functionDeclaration, q.expression]) {
    if (typeof code === 'string' && code.includes('--playwright--set--content--')) for (const t of code.matchAll(SET_CONTENT_LITERAL)) tags.add(t[1]);
  }
  const values = (v, depth) => {
    if (typeof v === 'string') { if (SET_CONTENT_VALUE.test(v)) tags.add(v); } else if (v && typeof v === 'object' && depth < 12) for (const x of Object.values(v)) values(x, depth + 1);
  };
  values(q.arguments, 0);
  return [...tags].slice(-8);
}

/** A frame's header: FIN, the opcode, the length, and for Chromium a mask bit with an all-zero
 *  key, which leaves the payload as it is (the key guards caches on shared paths; this hop is
 *  loopback). */
function frameHead(op, n, masked) {
  const h = Buffer.alloc((n < 126 ? 2 : n < 65536 ? 4 : 10) + (masked ? 4 : 0));
  h[0] = 128 | op;
  h[1] = (masked ? 128 : 0) | (n < 126 ? n : n < 65536 ? 126 : 127);
  if (n > 65535) h.writeBigUInt64BE(BigInt(n), 2); else if (n > 125) h.writeUInt16BE(n, 2);
  return h;
}

/** A client's payload p unmasked in place with the 4-byte key at k[at..at+3] (RFC 6455 5.3): the bytes up
 *  to a 4-byte boundary of p's memory one at a time, then whole 32-bit words (the key turned to start
 *  where they do, in memory order, so the platform's byte order does not matter), then the rest. */
const KEY = new Uint8Array(4), KEY32 = new Uint32Array(KEY.buffer);
function unmask(p, k, at) {
  const n = p.length;
  let i = 0;
  for (const lead = Math.min(n, (4 - (p.byteOffset & 3)) & 3); i < lead; i++) p[i] ^= k[at + (i & 3)];
  const words = (n - i) >>> 2;
  if (words) {
    for (let j = 0; j < 4; j++) KEY[j] = k[at + ((i + j) & 3)];
    const w = new Uint32Array(p.buffer, p.byteOffset + i, words), key = KEY32[0];
    for (let j = 0; j < words; j++) w[j] ^= key;
    i += words * 4;
  }
  for (; i < n; i++) p[i] ^= k[at + (i & 3)];
}

/** Reads WebSocket frames off a byte stream: each whole message goes to on(payload, raw, op),
 *  raw being the frame as it came when the message is one unmasked frame (to pass on as is),
 *  and each control frame to on(null, raw). Chunks are joined only once a frame is whole. A
 *  client's payload is unmasked in place. */
function frames(masked, on, max) {
  let q = [], have = 0, need = 2, parts = [], size = 0, first = 0;
  return (d) => {
    q.push(d); have += d.length;
    while (have >= need) {
      const b = q.length > 1 ? Buffer.concat(q, have) : q[0];
      q = [b];
      let n = b[1] & 127, o = n < 126 ? 2 : n < 127 ? 4 : 10;
      if (have < o) { need = o; continue; }
      if (n > 125) n = o > 4 ? Number(b.readBigUInt64BE(2)) : b.readUInt16BE(2);
      if ((b[0] & 15) < 8 && size + n > max) throw Object.assign(new Error('a message over the size limit'), { tooBig: true });
      if (masked) o += 4;
      if (have < (need = o + n)) continue;
      const raw = b.subarray(0, need), p = raw.subarray(o), op = b[0] & 15;
      q = have > need ? [b.subarray(need)] : []; have -= need; need = 2;
      if (op > 7) { on(null, raw); continue; }
      if (masked) unmask(p, raw, o - 4);
      if (op) first = op;
      parts.push(p); size += n;
      if (b[0] & 128) {
        const one = parts.length === 1;
        on(one ? p : Buffer.concat(parts), one && !masked ? raw : null, first);
        parts = []; size = 0;
      }
    }
  };
}

/** A binding's stand-in for the start of each new document (part 4), until the proxy puts the
 *  binding itself in its place: it keeps the page's calls, and hands them over to the one caller
 *  that knows the connection's secret (FLUSH). After that, a call through a reference the page
 *  kept to it (Playwright before 1.53 keeps one from the document's start) goes straight to the
 *  binding, through the apply it took then. Calls kept when the page leaves, with the binding in
 *  place but not yet flushed, are made through it then (pagehide). It answers a call that is not
 *  one string with the binding's own error (a plain Error, its message). It is not there when the
 *  page already has the name. */
const stubFor = (name, secret) => `(() => { const g = globalThis, n = ${JSON.stringify(name)}, k = ${JSON.stringify(secret)}, q = [], apply = Reflect.apply;
  if (Object.getOwnPropertyDescriptor(g, n)) return;
  let drained = false;
  const s = { [n](p) {
    if (arguments.length !== 1 || typeof p !== 'string') throw new Error('Invalid arguments: should be exactly one string.');
    if (p === k) { drained = true; return q.splice(0); }
    if (drained && g[n] !== s) return apply(g[n], g, [p]);
    if (q.length < 10000) q.push(p);
  } }[n];
  g[n] = s;
  g.addEventListener('pagehide', () => { if (!drained && g[n] !== s) { drained = true; for (const p of q.splice(0)) apply(g[n], g, [p]); } });
})();`;
/** Called on the stand-in, once the binding has replaced it: each kept call, through the binding. */
const FLUSH = 'function (k, n) { const q = this(k); if (Array.isArray(q)) for (const p of q) globalThis[n](p); }';

/** Agent-client compatibility (image.ts AGENT_COMPAT_ENV, the org's flags.browser_agent_compat): input
 *  focus and upload paths, below.
 *
 *  Input focus. A tab that is not in
 *  front draws no frames, so Chromium holds a mouse move for it until its 5 s fallback and a
 *  screenshot waits for a frame. agent-browser drives the tab it attached to without bringing it to
 *  the front (Playwright turns on focus emulation for every page it drives; agent-browser only for
 *  `tab keep live`), so once another tab was in front, each of its clicks took 5 s (Dev 2026-12-05:
 *  5018-5034 ms per Input.dispatchMouseEvent, the same against a local Chrome). With this on, the
 *  first input, screenshot or screencast a client sends on a page's session goes after
 *  Emulation.setFocusEmulationEnabled on that same session: the page draws and has the focus while
 *  that client is attached, as a tab does once a person switches to it, and Chromium ends it with
 *  the session. Once per session, so a client's own later setFocusEmulationEnabled stands. */
const AGENT_COMPAT = process.env.PT_BROWSER_AGENT_COMPAT === '1';
/** Upload paths. DOM.setFileInputFiles names files on the browser's own machine. A client on another
 *  machine (agent-browser `upload`, Playwright's setInputFiles over connectOverCDP) sends its own local
 *  path, which does not exist here, and Chromium then sets a file of 0 bytes under that name without
 *  an error (Dev 2026-12-05: `upload #f ./up.txt` answered Done and the page read up.txt, 0 bytes).
 *  With this on, a call that names a path that is not a readable file here is answered with an error
 *  that says where to put the file (the sandbox files API), and never reaches Chromium. */
const UPLOAD_HELP = "is not a file on the browser's machine. A Platinum browser runs on its own machine: write the file there first "
  + '(PUT /v1/sandboxes/{sandbox_id}/files?path=<the same path>), then pass that path';
/** The first path of a DOM.setFileInputFiles call that is not a readable regular file here, or null. */
function missingUpload(files) {
  if (!Array.isArray(files)) return null;
  const fs = require('fs');
  for (const f of files) {
    if (typeof f !== 'string') return String(f);
    try { const st = fs.statSync(f); if (!st.isFile()) return f; fs.accessSync(f, fs.constants.R_OK); } catch { return f; }
  }
  return null;
}
const NEEDS_FRONT = /"method"\s*:\s*"(Input\.(dispatch(Mouse|Key|Touch|Drag)Event|insertText|imeSetComposition|synthesize\w+Gesture|emulateTouchFromMouseEvent)|Page\.(captureScreenshot|startScreencast))"/;

/** Relays one client connection (c, the client's side; u, Chromium's socket with the upgrade
 *  request written) and answers the client's Runtime.enable on pages, frames and workers itself
 *  (part 4). Chromium's handshake answer goes on as it is; any error closes both. */
function hide(c, u, first, guarded) {
  // Read once a client: each is a read of the environment (a call into node's C++ each time).
  const speed = actionSpeed(), camo4 = camoWave4(), rm = reducedMotion();
  const sessions = new Map(), mine = new Map(), worlds = new Map();
  let next = FIRST_ID, gen = 0;
  // What the read queued (corked: batched), and a too-big message's close frame, go out before the sockets do.
  const close = (e) => {
    if (e && e.tooBig && !c.destroyed) c.write(TOO_BIG);
    for (const s of [c, u]) while (s.writableCorked) s.uncork();
    c.destroy(); u.destroy();
  };
  const key = (sessionId, id) => `${sessionId || ''} ${id}`;
  // What a binding's stand-in (stubFor) answers with its queue: no page knows it.
  // From the kernel, never node's own generator: in a live image this process was started in the
  // builder, so its generator's state is every clone's (image.ts LIVE_SH).
  const secret = urandom(16).toString('hex');
  // Backpressure: a destination that buffers pauses its source until it drains. A frame's header and
  // payload go in one write (corked: node then hands them to the kernel together).
  const write = (to, from, ...bufs) => {
    let ok = true;
    if (bufs.length > 1) to.cork();
    for (const b of bufs) ok = to.write(b) && ok;
    if (bufs.length > 1) to.uncork();
    if (!ok && !from.isPaused()) { from.pause(); to.once('drain', () => from.resume()); }
  };
  /** f run with both sockets corked: what it writes to either goes on in one write once it is done. */
  const batched = (f) => {
    c.cork(); u.cork();
    try { f(); } finally { c.uncork(); u.uncork(); }
  };
  const toClient = (o) => { const b = Buffer.from(JSON.stringify(o)); write(c, u, frameHead(1, b.length), b); };
  // A page created with a URL navigates as Chromium makes it, before any session holds it (part 2):
  // the client's Target.createTarget, and all it sends after, waits until the injector pauses
  // document requests; `creating`, by the command's id, ends that pause once the page is prepared.
  let gates = 0, gated = [];
  const creating = new Map();
  // The origin guard's interest in a client command's answer, by its id (part 8: the tab an agent's
  // Target.createTarget made, which that command's ticket is then bound to).
  const answers = new Map();
  const awaitAnswer = (id, sessionId, f) => answers.set(id, { sessionId, f });
  const up = (...bufs) => (gates ? void gated.push(bufs) : write(u, c, ...bufs));
  const gate = (p) => {
    gates++;
    p.then(() => { if (--gates) return; const q = gated; gated = []; for (const b of q) write(u, c, ...b); });
  };
  const emit = (sessionId, method, params) => toClient({ method, params, sessionId });
  /** One command of the proxy's own in a client's session: its result, or null. */
  const call = (sessionId, method, params) => new Promise((resolve) => {
    const id = next = next < LAST_ID ? next + 1 : FIRST_ID;
    mine.set(key(sessionId, id), resolve);
    const b = Buffer.from(JSON.stringify({ id, method, params, sessionId }));
    write(u, c, frameHead(1, b.length, true), b);
  });
  const contextOf = (r) => Number(/^-?\d+\.(\d+)\./.exec(r && r.objectId)?.[1]);

  /** A binding the client added for every context, in a new main world (part 4): the stand-in's
   *  queue is read, the binding put in its place, and each queued call made through it, in order. */
  async function bind(sessionId, id, name) {
    const stub = await call(sessionId, 'Runtime.evaluate', { expression: `globalThis[${JSON.stringify(name)}]`, contextId: id });
    await call(sessionId, 'Runtime.addBinding', { name, executionContextId: id });
    // Only the stand-in (its method's text, as V8 describes it, not as the page's toString would say):
    // in a document from before the binding there is none, or the binding itself.
    if (stub?.result?.objectId && String(stub.result.description).includes('q.splice(0)')) {
      call(sessionId, 'Runtime.callFunctionOn', { objectId: stub.result.objectId, functionDeclaration: FLUSH,
        arguments: [{ value: secret }, { value: name }], silent: true });
    }
  }

  /** A context the client is told of once, with the session's bindings for it added first. */
  function report(sessionId, s, id, frameId, name, isDefault) {
    if (!(id > 0) || s.contexts.has(id)) return;
    s.contexts.set(id, frameId);
    for (const [binding, world] of s.bindings) {
      if (world === null && isDefault && frameId && s.stubs.has(binding)) bind(sessionId, id, binding).catch(close);
      else if (world === null || world === name) call(sessionId, 'Runtime.addBinding', { name: binding, executionContextId: id });
    }
    const origin = frameId ? s.frames.get(frameId)?.origin ?? '' : s.url;
    emit(sessionId, 'Runtime.executionContextCreated', { context: {
      id, origin, name, ...(frameId ? { auxData: { isDefault, type: isDefault ? 'default' : 'isolated', frameId } } : {}),
    } });
  }

  /** One frame's main world and the client's named worlds, as its current document has them. With
   *  action speed (part 9) each named world is told as soon as Chromium answers for it, and the main
   *  world once its three more reads are answered; without it, all of them then, the main world first.
   *  Each read is a task on the page's main thread, which during a page load waits behind the page's
   *  own work: told after them, a client's utility world (Playwright's, where its waitForSelector looks
   *  for the element before adopting it into the main world) waited for all three. */
  async function readFrame(sessionId, s, f) {
    const g = ++gen;
    s.frames.set(f.id, { parent: f.parentId, origin: f.securityOrigin || '', gen: g });
    // A later document in this frame, the frame gone or Runtime disabled: this one is stale.
    const stale = () => !s.on || s.frames.get(f.id)?.gen !== g;
    const names = [...s.worlds];
    const ids = await Promise.all((names.length ? names : [WORLD]).map((worldName) =>
      call(sessionId, 'Page.createIsolatedWorld', { frameId: f.id, worldName, grantUniveralAccess: true }).then((r) => {
        if (speed && names.length && !stale()) report(sessionId, s, r?.executionContextId, f.id, worldName, false);
        return r;
      })));
    const doc = await call(sessionId, 'Runtime.evaluate', { expression: 'document', contextId: ids[0]?.executionContextId });
    const node = await call(sessionId, 'DOM.describeNode', { objectId: doc?.result?.objectId });
    const main = await call(sessionId, 'DOM.resolveNode', { backendNodeId: node?.node?.backendNodeId });
    if (stale()) return;
    report(sessionId, s, contextOf(main?.object), f.id, '', true);
    if (!speed) names.forEach((name, i) => report(sessionId, s, ids[i]?.executionContextId, f.id, name, false));
  }

  /** The contexts of a frame and of every frame under it end. */
  function gone(sessionId, s, frameId) {
    const under = (id) => { for (let x = id, n = 0; x !== undefined && n < 64; x = s.frames.get(x)?.parent, n++) if (x === frameId) return true; return false; };
    for (const [id, f] of s.contexts) {
      if (under(f)) { s.contexts.delete(id); emit(sessionId, 'Runtime.executionContextDestroyed', { executionContextId: id }); }
    }
    for (const id of [...s.frames.keys()]) if (under(id)) s.frames.delete(id);
  }

  async function enable(sessionId, s, id) {
    if (!s.on) {
      s.on = true;
      if (!/^(page|iframe)$/.test(s.type)) {
        report(sessionId, s, contextOf((await call(sessionId, 'Runtime.evaluate', { expression: 'self' }))?.result), undefined, '', true);
      } else {
        const all = [], walk = (t) => { if (!t) return; all.push(readFrame(sessionId, s, t.frame)); (t.childFrames || []).forEach(walk); };
        walk((await call(sessionId, 'Page.getFrameTree'))?.frameTree);
        await Promise.all(all);
      }
    }
    toClient({ id, result: {}, sessionId });
  }

  /** Input focus (AGENT_COMPAT above): a page's session is put in front of its first command that
   *  needs it, before that command, once. The answer is the proxy's own and reaches no client. */
  const fronted = new Set();
  const front = (text) => {
    if (!NEEDS_FRONT.test(text)) return;
    const sid = /"sessionId"\s*:\s*"([^"]+)"/.exec(text)?.[1];
    if (!sid || fronted.has(sid) || sessions.get(sid)?.type !== 'page') return;
    let m = null;
    try { m = JSON.parse(text); } catch { return; }
    if (m.sessionId !== sid || !NEEDS_FRONT.test(`"method":"${m.method}"`)) return;
    fronted.add(sid);
    call(sid, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  };

  const fromClient = frames(true, (p, raw, op) => {
    if (!p) return up(raw);
    const text = p.toString(), method = headMethod(text);
    // The guard reads a limited link's every command, and another connection's navigations (its NAV).
    if (originGuard && (guarded || method === null || guardReads(method)) && originGuard.command(text, guarded, sessions, toClient, awaitAnswer)) return;
    if (AGENT_COMPAT) {
      front(text);
      if (text.includes('"DOM.setFileInputFiles"')) {
        let u2 = null;
        try { u2 = JSON.parse(text); } catch { /* Chromium answers it */ }
        const missing = u2 && u2.method === 'DOM.setFileInputFiles' && missingUpload((u2.params || {}).files);
        if (missing) {
          return toClient({ id: u2.id, error: { code: -32000, message: `DOM.setFileInputFiles: ${JSON.stringify(missing).slice(0, 300)} ${UPLOAD_HELP}` },
            ...(u2.sessionId ? { sessionId: u2.sessionId } : {}) });
        }
      }
    }
    let m = null;
    if (method !== null
      ? READ_METHODS.has(method) || (HUMAN && method === 'Input.dispatchMouseEvent') || (speed && method === 'Page.captureScreenshot')
        || (rm && method === 'Emulation.setEmulatedMedia') || (CODE_METHODS.has(method) && text.includes('--playwright--set--content--'))
      : /"(Runtime\.(enable|disable|addBinding|removeBinding)|Page\.(createIsolatedWorld|addScriptToEvaluateOnNewDocument)|Target\.createTarget)"/.test(text)
        || text.includes('--playwright--set--content--') || (HUMAN && text.includes('"Input.dispatchMouseEvent"')) || (speed && text.includes('"Page.captureScreenshot"'))
        || (rm && text.includes('"Emulation.setEmulatedMedia"'))) {
      try { m = JSON.parse(text); } catch { /* Chromium answers it */ }
    }
    // A mouse's pressure (part 6): a press with no force of the client's own goes on with a mouse's.
    if (HUMAN && m && m.method === 'Input.dispatchMouseEvent' && m.params && m.params.force === undefined && (m.params.pointerType ?? 'mouse') === 'mouse') {
      m.params.force = MOUSE_FORCE;
      p = Buffer.from(JSON.stringify(m));
    }
    // Reduced motion (part 11): the client's own value of the feature stays out of Chromium, the rest goes on.
    if (rm && m && m.method === 'Emulation.setEmulatedMedia' && m.params && Array.isArray(m.params.features)
      && m.params.features.some((f) => f && f.name === REDUCED_MOTION.name)) {
      m.params.features = m.params.features.filter((f) => !(f && f.name === REDUCED_MOTION.name));
      p = Buffer.from(JSON.stringify(m));
    }
    const shot = speed && fastShot(m);
    if (shot) { const b = Buffer.from(JSON.stringify(shot)); return up(frameHead(op, b.length, true), b); }
    const s = m && sessions.get(m.sessionId), q = (m && m.params) || {};
    if (m && m.method === 'Target.createTarget' && typeof q.url === 'string' && !/^(about:blank)?$/.test(q.url)) {
      const h = holdDocuments();
      // Never held for good: a session that does not answer lets the command go as it would.
      if (h) { creating.set(m.id, { sessionId: m.sessionId, end: h.end }); gate(Promise.race([h.on, sleep(PREPARE_WAIT_MS)])); }
    }
    if (s) {
      if (m.method === 'Runtime.enable') return enable(m.sessionId, s, m.id).catch(close);
      if (m.method === 'Runtime.disable') { s.on = false; s.contexts.clear(); s.bindings.clear(); return toClient({ id: m.id, result: {}, sessionId: m.sessionId }); }
      if (m.method === 'Runtime.addBinding' && q.executionContextId === undefined && typeof q.name === 'string') {
        s.bindings.set(q.name, q.executionContextName ?? null);
        // Chromium adds a binding to a new document's context only with Runtime on: a stand-in
        // is there from the document's start, until the proxy reads the context (bind).
        if (q.executionContextName === undefined && /^(page|iframe)$/.test(s.type) && !s.stubs.has(q.name)) {
          s.stubs.set(q.name, null);
          call(m.sessionId, 'Page.addScriptToEvaluateOnNewDocument', { source: stubFor(q.name, secret) })
            .then((r) => { if (s.stubs.has(q.name)) s.stubs.set(q.name, r && r.identifier); });
        }
      }
      if (m.method === 'Runtime.removeBinding') {
        s.bindings.delete(q.name);
        const stub = s.stubs.get(q.name);
        s.stubs.delete(q.name);
        if (stub) call(m.sessionId, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: stub });
      }
      // Playwright's setContent waits for the console message it logs after document.open(),
      // which Chromium sends only with Runtime on: the proxy sends it, before the call runs.
      // The tag is read from the parsed call (setContentTags), not its text: from Playwright 1.66
      // it is a string literal inside the code, its quotes escaped on the wire.
      const tags = s.on && /^Runtime\.(callFunctionOn|evaluate)$/.test(m.method) ? setContentTags(q) : [];
      if (tags.length) {
        const context = q.executionContextId ?? q.contextId ?? contextOf(q);
        if (context > 0) for (const tag of tags) emit(m.sessionId, 'Runtime.consoleAPICalled', { type: 'debug', args: [{ type: 'string', value: tag }], executionContextId: context, timestamp: Date.now() });
      }
      if (m.method === 'Page.addScriptToEvaluateOnNewDocument' && q.worldName) s.worlds.add(q.worldName);
      if (m.method === 'Page.createIsolatedWorld') worlds.set(m.id, { sessionId: m.sessionId, frameId: q.frameId, name: q.worldName || '' });
    }
    if (op === 1 && camo4) { const renamed = clientNames(text, method); if (renamed !== null) p = Buffer.from(renamed); }
    up(frameHead(op, p.length, true), p);
  }, MAX_MESSAGE);

  const fromChromium = frames(false, (p, raw, op) => {
    const pass = () => (raw ? write(c, u, raw) : write(c, u, frameHead(op, p.length), p));
    if (!p) return write(c, u, raw);
    const h = /^\{"(?:id":(\d+)|method":"(Target\.attachedToTarget|Target\.detachedFromTarget|Page\.frameNavigated|Page\.frameDetached)")/.exec(p.toString('latin1', 0, 64));
    const id = h && Number(h[1]);
    if (!h || (h[1] && id < FIRST_ID && !worlds.has(id) && !creating.has(id) && !answers.has(id))) return pass();
    const m = JSON.parse(p.toString()), q = m.params || {}, s = sessions.get(m.sessionId);
    const said = h[1] && answers.get(id);
    if (said && said.sessionId === m.sessionId) { answers.delete(id); said.f(m.result || null); }
    const made = h[1] && creating.get(id);
    if (made && made.sessionId === m.sessionId) {
      creating.delete(id);
      const page = m.result && m.result.targetId;
      if (page) {
        fresh.add(page);
        setTimeout(() => fresh.delete(page), 2 * PREPARE_WAIT_MS);
        prepared(page).then(made.end);
      } else made.end();
      return pass();
    }
    if (h[1] && mine.has(key(m.sessionId, id))) { mine.get(key(m.sessionId, id))(m.result || null); return mine.delete(key(m.sessionId, id)); }
    if (h[1] && !worlds.has(id)) return pass();
    if (worlds.has(id)) {
      const w = worlds.get(id);
      if (w.sessionId === m.sessionId) {
        worlds.delete(id);
        if (s && s.on && m.result) report(m.sessionId, s, m.result.executionContextId, w.frameId, w.name, false);
      }
    } else if (h[2] === 'Target.attachedToTarget') {
      const t = q.targetInfo || {};
      if (HIDDEN.test(t.type)) {
        sessions.set(q.sessionId, { type: t.type, target: t.targetId, url: t.url, on: false, contexts: new Map(), frames: new Map(),
          worlds: new Set(), bindings: new Map(), stubs: new Map() });
      }
    } else if (h[2] === 'Target.detachedFromTarget') sessions.delete(q.sessionId);
    else if (s && s.on && h[2] === 'Page.frameDetached') gone(m.sessionId, s, q.frameId);
    else if (s && s.on && q.frame) {
      // As Chromium orders it: the old document's contexts end before the navigation is told.
      if (q.frame.id === s.target) { s.contexts.clear(); s.frames.clear(); emit(m.sessionId, 'Runtime.executionContextsCleared', {}); }
      else gone(m.sessionId, s, q.frame.id);
      pass();
      return readFrame(m.sessionId, s, q.frame).catch(close);
    }
    pass();
  }, MAX_MESSAGE_DOWN);

  let answer = Buffer.alloc(0);
  u.on('data', (d) => batched(() => {
    try {
      if (answer) {
        answer = Buffer.concat([answer, d]);
        const end = answer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const rest = answer.subarray(end + 4), ok = /^HTTP\/1\.1 101 /.test(answer.toString('latin1', 0, 13));
        write(c, u, answer.subarray(0, end + 4));
        answer = null;
        // A refusal (no WebSocket) goes on as it came.
        if (!ok) { u.removeAllListeners('data'); u.on('data', (x) => write(c, u, x)); return write(c, u, rest); }
        // A limited live link's connection hears its rules before anything of Chromium's (part 8).
        if (guarded) guarded.attach(toClient);
        d = rest;
      }
      if (d.length) fromChromium(d);
    } catch (e) { close(e); }
  }));
  c.on('data', (d) => batched(() => { try { fromClient(d); } catch (e) { close(e); } }));
  if (first && first.length) batched(() => { try { fromClient(first); } catch (e) { close(e); } });
}

// ── clients ─────────────────────────────────────────────────────────────────

const FILTER_FILE = process.env.PT_CDP_FILTER_FILE || '/var/lib/pt-browser-launch/cdp-filter.cjs';
let filter = null;
/** The restricted filter (part 3 above), null for a browser with full access, or false when this
 *  browser is restricted and has no filter that loads. */
function cdpFilter() {
  if (filter) return filter;
  if (require('fs').existsSync(FILTER_FILE)) {
    try { const f = require(FILTER_FILE); if (typeof f.relay === 'function') return (filter = f); log('restricted CDP: the filter has no relay'); }
    catch (e) { log('restricted CDP: the filter does not load:', e.message); }
    return false;
  }
  return process.env.PT_BROWSER_CDP_ACCESS === 'restricted' || (LIVE && liveOpts().PT_BROWSER_CDP_ACCESS === 'restricted') ? false : null;
}

const refuse = (s, status) => s.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');

// A live link limited to origins (part 8, origin-guard.cjs), beside this file as stealth.cjs is. A
// proxy without it serves every other connection and refuses a limited one (503).
let guardJs = null, originGuard = null;
try {
  guardJs = require(path.join(path.dirname(process.argv[1]), 'origin-guard.cjs'));
  originGuard = guardJs.createGuard({ browserPath, port: CHROMIUM_PORT, log, privateContext });
} catch (e) { log('origin guard: not loaded, limited live links are refused:', e.message); }
/** Whether the guard reads a command of this method from a connection it does not limit: a navigation, which
 *  leaves a ticket (origin-guard.cjs NAV_METHODS). A guard that does not name them is given every command. */
const guardReads = (method) => !(guardJs && guardJs.NAV_METHODS instanceof Set) || guardJs.NAV_METHODS.has(method);
/** Clients connected now (part 6: the downloads behavior is set again only once none is left). */
let clients = 0;
/** A refusal that names why: the code as a header and as the body. */
const refuseWith = (s, status, code) => s.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nX-PT-Browser-Error: ' + code
  + '\r\nContent-Type: text/plain\r\nContent-Length: ' + Buffer.byteLength(code) + '\r\n\r\n' + code);
const srv = http.createServer((q, r) => { r.writeHead(404, { 'content-length': 0 }).end(); });
srv.on('upgrade', async (q, c, head) => {
  c.on('error', () => {});
  if (!/^websocket$/i.test(q.headers.upgrade || '') || !q.headers['sec-websocket-key']) return refuse(c, '400 Bad Request');
  if (q.headers.origin && local(c)) return refuse(c, '403 Forbidden');
  // A limited live link's rules (part 8): none asked, or a list that is not one is refused.
  if (!guardJs && /pt_origins/i.test(q.url || '')) return refuse(c, '503 Service Unavailable');
  const rules = guardJs ? guardJs.rulesOf(q.url || '/') : undefined;
  if (rules === null) return refuse(c, '400 Bad Request');
  for (const end = Date.now() + EXIT_HOLD_WAIT_MS; fs.existsSync(EXIT_HOLD_FILE) && !exitRefused() && Date.now() < end && !c.destroyed;) await sleep(EXIT_HOLD_POLL_MS);
  const refused = exitRefused();
  if (refused) return refuseWith(c, '502 Bad Gateway', refused);
  if (fs.existsSync(EXIT_HOLD_FILE)) return refuseWith(c, '504 Gateway Timeout', 'browser_not_ready');
  // A live image before its release lets a client from inside the guest through at once (the
  // builder's watch: it must never count a miss there). Every other client is held until the
  // identity is applied, up to UPGRADE_WAIT_MS from its arrival: the session is marked ready only
  // after the release (the create's whole env, the guest's clock, the zone, the kills) and the
  // identity, so a client that connects the moment its create answers (the CP answers once this
  // proxy listens, which a live image's has since the bake) waits for both, and a Chromium the
  // supervisor restarts (about 2 s) too. Its options and filter are read once it is let in.
  const builderWatch = LIVE && local(c) && !released();
  const fast = fastReady();
  if (!builderWatch) {
    // Part 12: woken the moment the session is ready (a session opened again makes a new `ready`, so each
    // wait still ends within CHROMIUM_POLL_MS to read it, and to see the client gone).
    for (const end = Date.now() + (LIVE ? UPGRADE_WAIT_MS : INJECTOR_WAIT_MS); !injector.ok && Date.now() < end && !c.destroyed;) {
      await (fast ? Promise.race([injector.ready, sleep(CHROMIUM_POLL_MS)]) : sleep(CHROMIUM_POLL_MS));
    }
    // A live browser whose identity is still not on never fails open: the image's identity is not
    // the browser's (a regular one lets a client through without its fingerprint, as before).
    if (LIVE && !injector.ok) return refuse(c, '503 Service Unavailable');
  }
  // Part 12: the path the ready session is on, without asking a Chromium still starting for it again.
  let path = (fast && injector.ok && injector.path) || await browserPath();
  for (const end = Date.now() + UPGRADE_WAIT_MS; !path && Date.now() < end && !c.destroyed;) {
    await sleep(CHROMIUM_POLL_MS);
    path = await browserPath();
  }
  if (!path) return refuse(c, '503 Service Unavailable');
  // Asked last, so a filter the create wrote while this upgrade waited is the one it gets. The
  // builder's watch (a live image before its release) goes through unfiltered: nothing is a
  // browser's yet.
  const f = builderWatch ? null : cdpFilter(), events = builderWatch ? false : consoleEvents();
  if (f === false) return refuse(c, '503 Service Unavailable');
  // Its pause is on before the connection reaches Chromium; a guard that cannot start refuses it.
  let guarded;
  if (rules) {
    const held = await originGuard.open(rules, { kill: () => c.destroy() });
    if (!held) return refuse(c, '503 Service Unavailable');
    if (c.destroyed) return held.close();
    c.on('close', held.close);
    guarded = { rules, attach: held.attach };
  }
  let req = 'GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:' + CHROMIUM_PORT + '\r\n';
  for (let i = 0; i < q.rawHeaders.length; i += 2) {
    const h = q.rawHeaders[i].toLowerCase();
    if (keep.has(h) && !(h === 'sec-websocket-extensions' && (f || !events || guarded))) req += q.rawHeaders[i] + ': ' + q.rawHeaders[i + 1] + '\r\n';
  }
  const u = net.connect(CHROMIUM_PORT, '127.0.0.1');
  let gone = 0;
  clients++;
  const end = () => {
    u.destroy(); c.destroy();
    // Once Chromium has dropped the client's session (and with it any download behavior it set), and
    // no client is left whose own behavior this would replace.
    if (!gone++) { clients--; for (const ms of [200, 1500]) setTimeout(() => !clients && injector.dl && injector.dl(), ms); }
  };
  u.on('error', end); u.on('close', end); c.on('close', end);
  u.on('connect', () => {
    u.setNoDelay(true); c.setNoDelay(true);
    u.write(req + '\r\n');
    if (events && !guarded) {
      if (f) return f.relay(c, u, head, log, { fastAnswers: actionSpeed() });
      if (head && head.length) u.write(head);
      return void (u.pipe(c), c.pipe(u));
    }
    if (!f) return hide(c, u, head, guarded);
    const [a, b] = require('stream').duplexPair();
    f.relay(c, a, head, log, { fastAnswers: actionSpeed() });
    hide(b, u, undefined, guarded);
  });
});
srv.listen(PORT, process.env.PT_PROXY_HOST || '0.0.0.0', () => {
  startTiming.listen = Math.round(performance.now() - T0);
  // Part 12: Node loads its WebSocket client (undici) on first use, ~30 ms of a fresh process's CPU that the
  // session's first open paid after Chromium answered. Loaded once the port takes clients (the create waits for
  // that, never for this), while Chromium is still starting.
  if (fastReady()) setImmediate(() => void globalThis.WebSocket);
});
startInjector();
startKeeper();
