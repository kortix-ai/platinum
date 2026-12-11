// Restricted CDP: the frame filter the CDP proxy (cdp-proxy.cjs) puts between a client and
// Chromium for a browser created with cdp_access "restricted". The create writes this file into
// the guest (image.ts CDP_FILTER_FILE), root's, and the proxy loads it from there. A client can
// drive every page; it cannot read the browser's cookie jar or the guest's files through CDP.
//
// Three layers, and which one enforces what:
//   - Chromium's managed policy (image.ts restrictedPolicy) is the enforcing layer for where a
//     page can be: no file://, none of Chromium's own pages, nothing on its DevTools port on any
//     host, whoever sends the page there (a client, the page's own script, a redirect, a history
//     step). This filter does not answer a client until it has proven that policy in force on the
//     Chromium it fronts (policyProven: a hidden tab of its own sent to the DevTools port and to
//     file:// must come back blocked); unproven, every client gets a 503.
//   - The guest's network rules (image.ts restrictedNetScript) are the enforcing layer for what
//     Chromium can connect to on the guest itself: its loopback and its own address, whatever
//     name, redirect or script takes a page there, but for three loopback ports. The same proof
//     needs them in force too (a loopback server of its own, which the hidden tab must not reach),
//     so a guest that lost them (a cold boot from an older template) serves no client.
//   - This filter is the enforcing layer for which methods a client may call and what Chromium's
//     events carry (the allowlist, the parameter checks, the event scrubbing below). For where a
//     page is, it is defence in depth with known gaps: it learns of a page's own navigation, a
//     redirect or a script's history.back() only after the fact (from the client's session events
//     or from its discovery session), so a command can land on the new page before it hears; and
//     it checks destinations by name and address, so a public name that resolves to the guest's
//     loopback passes it (the network rules refuse that connection).
//
// Commands (client to Chromium) go through an allowlist of exact method names. Anything else is
// answered by the proxy with a CDP error and never reaches Chromium, so a method Chromium adds
// later is refused until it is listed here. A command is forwarded as the proxy re-serialized it,
// so Chromium parses exactly what was checked (no duplicate key or escape reads differently).
// Left out on purpose:
//   - the cookie jar: Network.getCookies, getAllCookies, Storage.getCookies (Playwright's
//     context.cookies() and storageState(), Puppeteer's cookies());
//   - site storage in bulk: DOMStorage, IndexedDB, CacheStorage;
//   - request bodies: Network.getRequestPostData (a login form's password);
//   - other channels: Target.exposeDevToolsProtocol (a page script gets an unfiltered session),
//     Target.sendMessageToTarget and non-flat attach (messages tunnelled inside a string),
//     openDevTools, setRemoteLocations, Tethering, Extensions, Tracing, HeapProfiler, Memory;
//   - the guest's files: drag data with file paths (the profile's cookie database is a file),
//     DOM.setFileInputFiles with any file but one the browser's owner put in through the API
//     (UPLOAD_DIR/<name>: root's directory, which neither Chromium's user nor a client can
//     write to, so nothing else can be named or linked there; browsers/files.ts), and
//     navigation to anything but the public web, data: and about:blank (file://, chrome://,
//     devtools://, view-source:);
//   - the guest itself: navigation, a new tab or a rewritten intercepted request may not go to a
//     loopback, private, link-local or guest address, a localhost name, or Chromium's DevTools
//     port on any host. A page on that port's origin could open tabs on file:// through its
//     /json/new and read what they load; the policy blocks those pages for any sender;
//   - resource bodies of anything but the public web: Page.getResourceContent and searchInResource
//     by the resource's own URL, Network.getResponseBody by the URL this session's Network events
//     gave the request (a request they never named is refused), Fetch's by the paused request's;
//     and none of a session's page reads while its main frame is navigating;
//   - drops of URL lists naming anything but web pages (a drop navigates the tab);
//   - turning certificate validation off: Security.setIgnoreCertificateErrors (what Playwright's
//     ignoreHTTPSErrors and Puppeteer's acceptInsecureCerts send), setOverrideCertificateErrors
//     and handleCertificateError. With validation off, anyone on the network path (a custom
//     proxy's upstream, a residential exit, a hostile network) could read the browser's HTTPS
//     traffic and the cookies in it. Refused on every connection, a live link's too (NEVER); a
//     certificate warning page cannot be clicked or typed past either (image.ts restrictedPolicy);
//   - an intercepted request sent on with another scheme (Fetch.continueRequest's url): Chromium
//     loads the answer under the page's own URL, so an https page sent on as http would run what
//     the network path served as the https origin, with its Secure cookies and storage;
//   - downloads anywhere but one directory: Browser.setDownloadBehavior's path is replaced with
//     DOWNLOAD_DIR (and its names are Chromium's GUIDs, which the CDP proxy renames), so a download
//     cannot land in the profile or anywhere a page loads from;
//   - a way around the guest's network: a browser context with a proxy of its own (proxyServer,
//     proxyBypassList; a proxy on the guest's loopback served its page under any public URL) or
//     with origins of universal network access (a page that reads the guest's loopback services
//     and Chromium's /json endpoints, and opens file:// tabs through /json/new): a context takes
//     disposeOnDetach only. A tab opens only in a context this filter saw made (or the default
//     one), not one made elsewhere with either. The local network permissions are never granted.
//     Where a method can change where the browser reaches (contexts, tabs, navigation, a request
//     sent on, interception, permissions, downloads) a parameter not listed here refuses the call,
//     so one Chromium adds later is refused until it is read;
//   - the browser's own pages: a session on a target that is not a web page, frame or worker
//     (chrome://newtab, the omnibox popup, an extension's worker, file://, the DevTools origin)
//     takes no command but the release of a target paused at its start. Those pages run with
//     powers no site has, such as the password manager's or a file page's reach into the disk.
//     A target is judged by what it is now, not only when it was attached: by where its main
//     frame is going as soon as the client's own session reports the navigation, and by what this
//     connection's own discovery session on Chromium (watchTargets) reports; either one closes
//     it. A history step the client asks for must name an entry this connection was shown, on a
//     page it may load.
// Kept: what Playwright's connectOverCDP and Puppeteer's connect send for page work (measured
// with both against Chromium 159), the dashboard's live view, and DOM, CSS, Accessibility,
// DOMSnapshot, Input, Runtime and Emulation, which act inside the page only. Among them
// Page.createIsolatedWorld's grantUniveralAccess (Playwright's utility world): measured on
// Chromium 159, its fetch and XHR read no loopback service, no /json endpoint and no file://.
//
// Extensions (browsers/extensions.ts): a content script runs in an isolated world of the page,
// with its extension's powers. A client never hears of such a world (its
// Runtime.executionContextCreated, origin chrome-extension://, is dropped), and a command that
// names an execution context (Runtime.evaluate's contextId or uniqueContextId, the
// executionContextId of callFunctionOn, compileScript, runScript, globalLexicalScopeNames,
// addBinding, DOM.resolveNode) must name one this connection was told of on that session: a page's
// own world, a world it created (Page.createIsolatedWorld), a worker's. A context id it guessed is
// refused, and so is one it was told of before the session's contexts were cleared or destroyed: a
// new renderer (a cross-site navigation) numbers its contexts from 1 again, so an old page's id
// named an extension's world on the next site (2026-12-04, with console_events). So a context id
// is taken only while every document change of the session reaches this filter as
// Runtime.executionContextsCleared: the client has Runtime on, and Page on a page or frame (the
// proxy's hidden Runtime clears on the client's Page events). Without them, ids of worlds a client
// made on one site named the extension's worlds on a next one with frames, both with and without
// console_events (2026-12-04). A uniqueContextId is unique across renderers and needs neither.
// What remains: a context id sent in the instant between a cross-site commit and its clear
// reaching this filter (one round trip on the guest's loopback) can still land in the new
// renderer; refusing every context id while a page navigates would break clients that evaluate
// through a navigation.
//   What a context's script makes reaches a client only from a context it was told of:
// Runtime.consoleAPICalled, exceptionThrown, inspectRequested and bindingCalled from any other (a
// content script's console.log or uncaught error, with console_events) are dropped, and a remote
// object of an unknown context is taken out of Log.entryAdded and WebMCP.toolResponded. A remote
// object id (V8's `<isolate>.<context>.<n>`, where a call on the object runs) that a command names
// (objectId, promiseObjectId, prototypeObjectId, errorObjectId, callFunctionOn's arguments) must
// be of an isolate and context this connection was handed an object of on that session, in an
// answer to its own command or an event it was passed; anything else, a guessed or forged id or
// one that is not V8's form, is refused. The isolate is random per renderer, so an id from an old
// page never names a world of the next. With console_events and no such check, a content script's
// console.log argument, its uncaught error, or a forged `<isolate>.<n>.1` ran
// Runtime.callFunctionOn in the extension's world and read chrome.storage.local (review of #4055).
// The extension's own pages are kept off by the policy (extensionsGuest.ts).
//
// Events (Chromium to client) of Network, Fetch and Audits lose every Cookie, Set-Cookie,
// Authorization and Proxy-Authorization header, the cookie lists of the ExtraInfo events
// (associatedCookies, blockedCookies, exemptedCookies), raw header text, a cookie issue's raw
// Set-Cookie line, and request bodies (postData). Target.receivedMessageFromTarget is dropped.
// Every other message passes as Chromium sent it.
//
// Certificate validation is never turned off: Security.setIgnoreCertificateErrors (Playwright's
// ignoreHTTPSErrors), setOverrideCertificateErrors and handleCertificateError are refused. With
// validation off, a network path the client chose (its own proxy) could serve the browser's https
// pages and scripts, a login page's included, as the real origin.
//
// Private contexts (pt-private-contexts-v1). The browser's login component (browsers/
// credentialGuest.ts) types a stored password in a tab of a browser context of its own, made on
// Chromium's own DevTools port, and names that context in PRIVATE_DIR (a file per context id, only
// root writes there) before it opens the tab. For a client, such a context and everything in it
// does not exist: no event naming one of its targets or the context reaches it (a Target event, an
// origin guard's Platinum.navigationBlocked, any other: privateMessage), an attach Chromium makes
// for it (a browser-wide setAutoAttach) is released and detached on its behalf before it hears
// (a window the login's page opens, a page with an opener, is only detached: Chromium runs such a
// window on the first release of any session holding it, and only the login component may let it
// go, once it refuses its every request; cdp-proxy.cjs part 2), no message of that session
// reaches it, Target.getTargets and getBrowserContexts answer without them, and a command naming
// one of their targets or the context is answered as Chromium answers an unknown one.
// Fetch.enable on the browser target is refused: it would pause every request of every context
// (the login's included) for this client to read, rewrite or answer. The login component runs
// only beside a filter carrying this mark.
//
// What it cannot stop: Runtime.evaluate reads what the page's own script can (document.cookie
// without httpOnly cookies, localStorage, a token in the page), and the client acts as the user
// for as long as it holds the URL.
//
// The relay terminates both WebSocket framings (RFC 6455). The proxy asks Chromium for no
// extension, so frames are never compressed; a 101 that names one closes the connection.

'use strict';

/** This filter's generation: raised whenever the filter or the restricted policy (image.ts
 *  restrictedPolicy) changes in a way a browser that already runs must get. The control plane
 *  records the generation each restricted browser's guest was last proven to run and brings an
 *  older guest up to date in place (apps/api/src/browsers/service.ts keepRestrictedCurrent); a
 *  guest at a higher one (a newer control plane's, during a rolling deploy) is left as it is.
 *  A restricted client may ask for it (Platinum.restrictedGeneration, answered here), which is how
 *  a proof knows the filter it reached is this one. restrictedCdp.test.ts pins what it stands for. */
const GENERATION = 5;
/** The loopback port of the policy proof's TLS server (untrustedSite): Chromium connects to it from
 *  the browser user's network rules, which let this port and two others through. PT_PROOF_PORT=0 in
 *  a test that runs several guests in one namespace. */
const PROOF_PORT = process.env.PT_PROOF_PORT === undefined ? 18121 : Number(process.env.PT_PROOF_PORT);
const GENERATION_METHOD = 'Platinum.restrictedGeneration';

/** Exact methods a client may send, by domain. */
const ALLOWED = {
  Accessibility: 'disable enable getPartialAXTree getFullAXTree getRootAXNode getAXNodeAndAncestors getChildAXNodes queryAXTree',
  Audits: 'disable enable checkContrast checkFormsIssues',
  Browser: 'getVersion setDownloadBehavior cancelDownload getWindowForTarget getWindowBounds setWindowBounds setPermission grantPermissions resetPermissions close',
  CSS: 'addRule collectClassNames createStyleSheet disable enable forcePseudoState forceStartingStyle forcePositionTryOption getBackgroundColors '
    + 'getComputedStyleForNode resolveValues getLonghandProperties getInlineStylesForNode getAnimatedStylesForNode getMatchedStylesForNode '
    + 'getEnvironmentVariables getMediaQueries getPlatformFontsForNode getStyleSheetText getLayersForNode getLocationForSelector '
    + 'trackComputedStyleUpdatesForNode trackComputedStyleUpdates takeComputedStyleUpdates setEffectivePropertyValueForNode '
    + 'setPropertyRulePropertyName setKeyframeKey setMediaText setContainerQueryText setSupportsText setScopeText setRuleSelector '
    + 'setStyleSheetText setStyleTexts startRuleUsageTracking stopRuleUsageTracking takeCoverageDelta',
  DOM: 'collectClassNamesFromSubtree copyTo describeNode scrollIntoViewIfNeeded disable discardSearchResults enable focus getAttributes '
    + 'getBoxModel getContentQuads getDocument getFlattenedDocument getNodesForSubtreeByStyle getNodeForLocation getOuterHTML '
    + 'getRelayoutBoundary getSearchResults hideHighlight highlightNode highlightRect markUndoableState moveTo performSearch '
    + 'pushNodeByPathToFrontend pushNodesByBackendIdsToFrontend querySelector querySelectorAll getTopLayerElements getElementByRelation '
    + 'redo removeAttribute removeNode requestChildNodes requestNode resolveNode setAttributeValue setAttributesAsText '
    + 'setNodeStackTracesEnabled getNodeStackTraces getDetachedDomNodes setInspectedNode setNodeName setNodeValue setOuterHTML undo '
    + 'getFrameOwner getContainerForNode getQueryingDescendantsForContainer getAnchorElement setFileInputFiles',
  DOMDebugger: 'getEventListeners',
  DOMSnapshot: 'disable enable getSnapshot captureSnapshot',
  Emulation: 'canEmulate clearDeviceMetricsOverride clearGeolocationOverride resetPageScaleFactor setFocusEmulationEnabled '
    + 'setAutoDarkModeOverride setCPUThrottlingRate setDefaultBackgroundColorOverride setSafeAreaInsetsOverride setDeviceMetricsOverride '
    + 'setScrollbarsHidden setDocumentCookieDisabled setEmitTouchEventsForMouse setEmulatedMedia setEmulatedVisionDeficiency '
    + 'setGeolocationOverride setIdleOverride clearIdleOverride setNavigatorOverrides setPageScaleFactor setScriptExecutionDisabled '
    + 'setTouchEmulationEnabled setVirtualTimePolicy setLocaleOverride setTimezoneOverride setVisibleSize setDisabledImageTypes '
    + 'setHardwareConcurrencyOverride setUserAgentOverride setAutomationOverride',
  Fetch: 'disable enable failRequest fulfillRequest continueRequest continueWithAuth continueResponse getResponseBody takeResponseBodyAsStream',
  IO: 'read close',
  Input: 'dispatchDragEvent dispatchKeyEvent insertText imeSetComposition dispatchMouseEvent dispatchTouchEvent cancelDragging '
    + 'emulateTouchFromMouseEvent setIgnoreInputEvents setInterceptDrags synthesizePinchGesture synthesizeScrollGesture synthesizeTapGesture',
  Inspector: 'disable enable',
  Log: 'clear disable enable startViolationsReport stopViolationsReport',
  Network: 'enable disable setCacheDisabled setBypassServiceWorker setExtraHTTPHeaders setUserAgentOverride emulateNetworkConditions '
    + 'emulateNetworkConditionsByRule overrideNetworkState setBlockedURLs getResponseBody searchInResponseBody setCookie setCookies '
    + 'deleteCookies clearBrowserCookies clearBrowserCache canClearBrowserCache canClearBrowserCookies canEmulateNetworkConditions setAttachDebugStack',
  Overlay: 'disable enable hideHighlight highlightFrame highlightNode highlightQuad highlightRect highlightSourceOrder setInspectMode '
    + 'setShowAdHighlights setPausedInDebuggerMessage setShowDebugBorders setShowFPSCounter setShowGridOverlays setShowFlexOverlays '
    + 'setShowScrollSnapOverlays setShowContainerQueryOverlays setShowPaintRects setShowLayoutShiftRegions setShowScrollBottleneckRects '
    + 'setShowHitTestBorders setShowWebVitals setShowViewportSizeOnResize',
  Page: 'addScriptToEvaluateOnLoad addScriptToEvaluateOnNewDocument bringToFront captureScreenshot clearDeviceMetricsOverride '
    + 'clearDeviceOrientationOverride clearGeolocationOverride close createIsolatedWorld disable enable getFrameTree getLayoutMetrics '
    + 'getNavigationHistory getResourceContent getResourceTree handleJavaScriptDialog navigate navigateToHistoryEntry printToPDF reload '
    + 'removeScriptToEvaluateOnLoad removeScriptToEvaluateOnNewDocument resetNavigationHistory screencastFrameAck searchInResource '
    + 'setAdBlockingEnabled setBypassCSP setDeviceMetricsOverride setDeviceOrientationOverride setDocumentContent setFontFamilies '
    + 'setFontSizes setGeolocationOverride setInterceptFileChooserDialog setLifecycleEventsEnabled setPrerenderingAllowed '
    + 'setTouchEmulationEnabled setWebLifecycleState startScreencast stopLoading stopScreencast getAnnotatedPageContent',
  Performance: 'disable enable setTimeDomain getMetrics',
  PerformanceTimeline: 'enable',
  Runtime: 'awaitPromise callFunctionOn compileScript disable discardConsoleEntries enable evaluate getIsolateId getHeapUsage getProperties '
    + 'globalLexicalScopeNames queryObjects releaseObject releaseObjectGroup runIfWaitingForDebugger runScript setAsyncCallStackDepth '
    + 'setCustomObjectFormatterEnabled setMaxCallStackSizeToCapture terminateExecution addBinding removeBinding getExceptionDetails',
  Security: 'disable enable',
  Storage: 'setCookies clearCookies',
  // attachToBrowserTarget opens a flat session on this same connection, which this filter reads
  // like any other (Playwright's newCDPSession asks for it).
  Target: 'activateTarget attachToTarget attachToBrowserTarget closeTarget createBrowserContext getBrowserContexts createTarget '
    + 'detachFromTarget disposeBrowserContext getTargetInfo getTargets setAutoAttach setDiscoverTargets',
  WebMCP: 'enable disable invokeTool cancelInvocation',
};
const METHODS = new Set(Object.entries(ALLOWED).flatMap(([d, m]) => m.split(' ').map((x) => `${d}.${x}`)));

// ── where the browser may go ────────────────────────────────────────────────

const os = require('os'), http = require('http');
/** Chromium's DevTools port (the proxy's PT_CHROMIUM_PORT; image.ts CHROMIUM_CDP_PORT). */
const DEVTOOLS_PORT = Number(process.env.PT_CHROMIUM_PORT || 9222);
/** Where every download of a restricted browser lands: beside the profile, never inside it. */
const DOWNLOAD_DIR = process.env.PT_CDP_DOWNLOAD_DIR || '/var/lib/platinum-browser/downloads';
/** Where the API puts the files a browser's owner uploads (browsers/files.ts UPLOAD_DIR). */
const UPLOAD_DIR = process.env.PT_CDP_UPLOAD_DIR || '/var/lib/pt-browser-files/uploads';
/** One file the API uploaded: exactly UPLOAD_DIR/<name>, the name as the API allows one (no
 *  slash, no leading dot, no control character, at most 255 bytes), so no spelling reaches
 *  another directory. */
const uploadPath = (s) => typeof s === 'string' && s.startsWith(UPLOAD_DIR + '/')
  && /^[^/.\x00-\x1f\x7f][^/\x00-\x1f\x7f]*$/.test(s.slice(UPLOAD_DIR.length + 1)) && Buffer.byteLength(s.slice(UPLOAD_DIR.length + 1)) <= 255;
/** Where the login component names its private browser contexts (browsers/credentialGuest.ts). */
const PRIVATE_DIR = '/var/lib/pt-browser-launch/private-contexts';
const privateDir = () => process.env.PT_CDP_PRIVATE_DIR || PRIVATE_DIR;
const fs = require('fs');
/** Contexts known to be private: a context is named before anything is made in it, and never unnamed while it lives. */
const privateSeen = new Set();
/** A browser context the login component named private. Asked of the file system each time it is
 *  not known yet (never cached as public: a context is named just after Chromium makes it). */
function privateContext(id) {
  if (typeof id !== 'string' || !/^[0-9A-Fa-f]{16,64}$/.test(id)) return false;
  if (privateSeen.has(id)) return true;
  let named = false;
  try { named = fs.existsSync(`${privateDir()}/${id}`); } catch { /* not named */ }
  if (named) { if (privateSeen.size >= 4096) privateSeen.clear(); privateSeen.add(id); }
  return named;
}
/** A private context's target, by its id: one this connection learned is (st.hidden), or one its
 *  discovery session (watchTargets) saw in a private context, though the client never heard of it. */
const privateTarget = (st, id) => typeof id === 'string' && (st.hidden.has(id) || !!(st.targets.get(id) || {}).private);

const v4 = (h) => { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h); return m ? m.slice(1).map(Number) : null; };
/** An IPv6 literal as 8 numbers ("[::1]" or a bare "::1"), or null. */
function v6(h) {
  let s = h.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const quad = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (quad) {
    const q = v4(quad[1]);
    if (!q) return null;
    s = s.slice(0, -quad[1].length) + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const groups = halves.length === 2 ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}
/** Not the public internet: this-network, private, shared (CGNAT), loopback, link-local,
 *  IETF special, benchmarking, multicast and reserved IPv4. */
const privateV4 = ([a, b, c]) => a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) || (a === 169 && b === 254)
  || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 192 && b === 0 && c === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
/** The guest's own names and addresses, read once (this module lives as long as the proxy). */
const LOCAL_NAMES = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);
const GUEST = new Set();
try {
  const name = os.hostname().toLowerCase();
  if (name) { LOCAL_NAMES.add(name); LOCAL_NAMES.add(name.split('.')[0]); }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) { const g = a.family === 'IPv6' || a.family === 6 ? v6(a.address) : v4(a.address); if (g) GUEST.add(g.join(':')); }
  }
} catch { /* none known: the ranges above still apply */ }

/** An http(s) URL (parsed) on the public internet: not the guest, not a private network, not
 *  Chromium's DevTools port on any host. Hosts are compared as Chromium and the URL standard
 *  write them, so 127.1, 0x7f000001 and [::ffff:7f00:1] are all 127.0.0.1. */
function publicHttp(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (Number(u.port || (u.protocol === 'https:' ? 443 : 80)) === DEVTOOLS_PORT) return false;
  const h = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (!h) return false;
  if (h.startsWith('[')) {
    const g = v6(h);
    // Global unicast only (2000::/3), and not 6to4, which carries an IPv4 address inside.
    return !!g && g[0] >= 0x2000 && g[0] < 0x4000 && g[0] !== 0x2002 && !GUEST.has(g.join(':'));
  }
  const q = v4(h);
  if (q) return !privateV4(q) && !GUEST.has(q.join(':'));
  return !LOCAL_NAMES.has(h) && !h.endsWith('.localhost');
}
const parse = (s) => { try { return new URL(s); } catch { return null; } };
const publicHttpUrl = (s) => typeof s === 'string' && !!parse(s) && publicHttp(parse(s));
/** A page the browser may be sent to: the public web, inline data, or a blank page. The URL is
 *  read as the URL standard reads it (Chromium's parser agrees on schemes and hosts), and one
 *  that does not parse goes nowhere. */
const webUrl = (s) => {
  if (s === undefined || s === '') return true;
  if (typeof s !== 'string') return false;
  const u = parse(s);
  return !!u && (u.protocol === 'data:' || (u.protocol === 'about:' && u.pathname === 'blank') || publicHttp(u));
};
/** A history entry a client may step to: one of the above, by its exact recorded URL. */
const historyUrl = (s) => typeof s === 'string' && s !== '' && webUrl(s);

/** The browser contexts made through this filter (Target.createBrowserContext, as Chromium answered
 *  it), across this proxy's connections: the ones a client may open a tab in besides the default.
 *  This module lives as long as the proxy; an upgrade restarts Chromium with it, so no context made
 *  under an older filter outlives it. */
const CONTEXTS = new Map();
/** What one connection has seen: its sessions (sessionId -> target as last announced, with a
 *  main-frame navigation in flight), the current state of every target (from its own discovery
 *  session, watchTargets), the history entries each session was shown, the requests Fetch paused
 *  and the requests the Network domain reported, each with its URL, and the browser contexts made
 *  (CONTEXTS). */
const newState = (sessions = new Map()) => ({
  sessions, targets: new Map(), history: new Map(), asked: new Map(), paused: new Map(), requests: new Map(),
  // Execution contexts a client may name (key(sessionId, id), and uniqueIds), the names of the
  // extension worlds it may not, and the Page.createIsolatedWorld asks whose answer adds one.
  contexts: new Map(), uniqueContexts: new Map(), extensionWorlds: new Set(), isolatedAsks: new Map(),
  // The isolate and context of every remote object this connection was handed (key(sessionId,
  // "<isolate>.<context>")), and its asks whose answer may hand it one (OBJECT_ANSWERS).
  objects: new Map(), objectAsks: new Map(),
  // key(sessionId, domain) for Runtime and Page while the client has them on (see the top).
  domains: new Set(),
  // Private contexts (header): their targets and the sessions Chromium attached this connection
  // to on them, target queries whose answers are cut, the commands this filter sends Chromium on
  // the client's behalf (outbox, drained by the relay) and the ids they went with (own).
  hidden: new Set(), hiddenSessions: new Set(), outbox: [], own: new Set(),
  // The browser contexts made through this filter, across connections (CONTEXTS).
  browserContexts: CONTEXTS,
});
const LIMIT = 16384;
/** Sets `key` as the newest entry of `map` (a key set again moves to the end), dropping the oldest
 *  past LIMIT: the least recently used goes first. */
const remember = (map, key, value) => { map.delete(key); if (map.size >= LIMIT) map.delete(map.keys().next().value); map.set(key, value); };
const keep = (set, value) => { if (set.size >= LIMIT) set.delete(set.values().next().value); set.add(value); };
/** Answers a connection waits to read (st.asked): what each one asked for. */
const HISTORY = 'history', CONTEXT = 'context';
const key = (sessionId, id) => `${typeof sessionId === 'string' ? sessionId : ''} ${id}`;

/** The Fetch commands that let a paused request go, after which its URL is forgotten. */
const SETTLES = new Set(['Fetch.continueRequest', 'Fetch.failRequest', 'Fetch.fulfillRequest', 'Fetch.continueResponse']);
/** Fetch.continueRequest: a URL it names must be public and keep the scheme of the request Fetch
 *  paused (one this connection never saw paused cannot be rewritten). Chromium loads a rewritten
 *  request's answer under the page's own URL: an https page sent on as http would run what the
 *  network path served with the https origin's Secure cookies and storage. A method, body or
 *  header change only on a request that goes to the public web (named here, or as Fetch paused
 *  it). A plain continue changes nothing and always goes on. */
function continueOk(p, m, st) {
  const was = st.paused.get(key(m.sessionId, p.requestId));
  if (p.url !== undefined && (!publicHttpUrl(p.url) || !publicHttpUrl(was) || parse(was).protocol !== parse(p.url).protocol)) return false;
  if (p.url === undefined && p.method === undefined && p.postData === undefined && p.headers === undefined) return true;
  return publicHttpUrl(p.url !== undefined ? p.url : was);
}

/** A resource whose body a client may read: one a public web page loads (http(s) on the public
 *  internet, inline data, a blob of a public page, about:). A file:// resource, the DevTools
 *  origin's or the guest's never, whichever page holds it. */
const webResource = (s) => {
  const u = typeof s === 'string' ? parse(s) : null;
  if (!u) return false;
  if (u.protocol === 'data:' || u.protocol === 'about:') return true;
  if (u.protocol === 'blob:') { const inner = parse(u.pathname); return !!inner && publicHttp(inner); }
  return publicHttp(u);
};
const requestUrl = (m, p, st) => st.requests.get(key(m.sessionId, p.requestId));
const pausedUrl = (m, p, st) => st.paused.get(key(m.sessionId, p.requestId));
/** Reads of a page's resources, refused on a session whose main frame is navigating (below). */
const PAGE_READS = new Set(['Page.getResourceContent', 'Page.searchInResource', 'Network.getResponseBody', 'Network.searchInResponseBody']);
/** How long a main-frame navigation holds PAGE_READS at most, for one whose end Chromium never reports. */
const NAV_SETTLE_MS = 1500;
/** Drag data: no files by path, and a URL list (what a drop navigates to) names web pages only. */
function dragOk(p) {
  if (!p.data) return true;
  if (p.data.files !== undefined && !(Array.isArray(p.data.files) && !p.data.files.length)) return false;
  const items = Array.isArray(p.data.items) ? p.data.items : [];
  return items.every((it) => !it || typeof it !== 'object' || !/uri-list|x-moz-url/i.test(String(it.mimeType || ''))
    || String(it.data || '').split(/\r?\n/).every((l) => { const x = l.trim(); return !x || x.startsWith('#') || webUrl(x); }));
}

/** True when every parameter is one of `names`: where a method can change what the browser reaches,
 *  a parameter Chromium adds later is refused until it is read and listed (Chromium 159's own). */
const only = (...names) => { const known = new Set(names); return (p) => Object.keys(p).every((k) => known.has(k)); };
const all = (...checks) => (p, m, st) => checks.every((c) => c(p, m, st));
/** The permissions that open the guest's own network to a page (Local Network Access: localNetwork,
 *  localNetworkAccess, loopbackNetwork, and their descriptor names), or a socket API: never granted.
 *  By name, so one Chromium adds under a like name is refused too. */
const NETWORK_PERMISSION = /network|loopback|socket/i;
const permissionOk = (name) => typeof name === 'string' && !NETWORK_PERMISSION.test(name);
/** A tab's context: the default one (none named), or one this filter saw made. */
const contextOk = (p, _m, st) => p.browserContextId === undefined || (typeof p.browserContextId === 'string' && (st.browserContexts || CONTEXTS).has(p.browserContextId));

/** Allowed methods whose parameters could reach past the page; false refuses the call. */
const CHECKS = new Map([
  ['Page.navigate', all(only('url', 'referrer', 'transitionType', 'frameId', 'referrerPolicy'), (p) => webUrl(p.url))],
  ['Target.createTarget', all(only('url', 'left', 'top', 'width', 'height', 'windowState', 'browserContextId', 'enableBeginFrameControl',
    'newWindow', 'background', 'forTab', 'hidden', 'focus'), (p) => webUrl(p.url), contextOk)],
  // A context of the browser's own network and proxy: no proxyServer, proxyBypassList or
  // originsWithUniversalNetworkAccess (Playwright's newContext sends disposeOnDetach alone,
  // Puppeteer's createBrowserContext nothing).
  ['Target.createBrowserContext', all(only('disposeOnDetach'), (p) => p.disposeOnDetach === undefined || typeof p.disposeOnDetach === 'boolean')],
  ['Fetch.continueRequest', all(only('requestId', 'url', 'method', 'postData', 'headers', 'interceptResponse'), continueOk)],
  // A page's, a frame's or a worker's own requests only: on the browser target it pauses every
  // request of every context, a private one's (the header) included.
  ['Fetch.enable', all(only('patterns', 'handleAuthRequests'),
    (p, m, st) => typeof m.sessionId === 'string' && !!st.sessions.get(m.sessionId) && st.sessions.get(m.sessionId).type !== 'browser')],
  ['Browser.setDownloadBehavior', only('behavior', 'browserContextId', 'downloadPath', 'eventsEnabled')],
  ['Browser.grantPermissions', all(only('permissions', 'origin', 'browserContextId'), (p) => Array.isArray(p.permissions) && p.permissions.every(permissionOk))],
  // Denying one is fine; granting it, or leaving it to a prompt, is not.
  ['Browser.setPermission', all(only('permission', 'setting', 'origin', 'embeddedOrigin', 'browserContextId'),
    (p) => !!p.permission && typeof p.permission === 'object' && (p.setting === 'denied' || permissionOk(p.permission.name)))],
  // Only an entry this session was shown by Page.getNavigationHistory (what Playwright's and
  // Puppeteer's goBack and goForward send first), on a page Page.navigate could go to.
  ['Page.navigateToHistoryEntry', (p, m, st) => historyUrl(st.history.get(typeof m.sessionId === 'string' ? m.sessionId : '')?.get(p.entryId))],
  // Only flat sessions: a non-flat one carries its messages inside Target.sendMessageToTarget.
  ['Target.attachToTarget', (p) => p.flatten === true],
  ['Target.setAutoAttach', (p) => !p.autoAttach || p.flatten === true],
  // Drag data may name files by path, which the page could then read, or a file:// URL to drop.
  ['Input.dispatchDragEvent', dragOk],
  // A file input takes only files the owner uploaded through the API (uploadPath).
  ['DOM.setFileInputFiles', (p) => Array.isArray(p.files) && p.files.every(uploadPath)],
  // Bodies of the guest's files or the DevTools origin's pages never come back, even on a page
  // that moved to file:// before this connection heard of it: the resource's own URL decides,
  // and a request this session's Network events did not name is refused.
  ['Page.getResourceContent', (p) => webResource(p.url)],
  ['Page.searchInResource', (p) => webResource(p.url)],
  ['Network.getResponseBody', (p, m, st) => webResource(requestUrl(m, p, st))],
  ['Network.searchInResponseBody', (p, m, st) => webResource(requestUrl(m, p, st))],
  ['Fetch.getResponseBody', (p, m, st) => webResource(pausedUrl(m, p, st))],
  ['Fetch.takeResponseBodyAsStream', (p, m, st) => webResource(pausedUrl(m, p, st))],
]);

/** The parameters that name an execution context, by method. */
const CONTEXT_PARAMS = new Map([
  ['Runtime.evaluate', ['contextId', 'uniqueContextId']], ['Runtime.callFunctionOn', ['executionContextId', 'uniqueContextId']],
  ['Runtime.compileScript', ['executionContextId']], ['Runtime.runScript', ['executionContextId']],
  ['Runtime.globalLexicalScopeNames', ['executionContextId']], ['Runtime.addBinding', ['executionContextId']],
  ['DOM.resolveNode', ['executionContextId']],
]);
/** A V8 remote object id, `<isolate>.<context>.<n>`: the isolate and context a call on it runs in,
 *  as a key of `objects`, or null for anything else. */
const OBJECT_ID = /^(-?\d{1,20})\.(\d{1,10})\.\d{1,10}$/;
const objectWorld = (id) => { const w = typeof id === 'string' ? OBJECT_ID.exec(id) : null; return w ? { isolate: w[1], context: Number(w[2]) } : null; };
const objectKey = (sessionId, w) => key(sessionId, `${w.isolate}.${w.context}`);
/** The remote object ids a command names: each parameter named objectId or *ObjectId, and the
 *  objectId of each entry of a list parameter (Runtime.callFunctionOn's arguments). Every
 *  Runtime.RemoteObjectId parameter of an allowed method is one of these (extensions.e2e.test.ts
 *  checks it against Chromium's own protocol). */
function objectIdsOf(p) {
  const out = [];
  for (const k of Object.keys(p)) {
    const v = p[k];
    if (k === 'objectId' || k.endsWith('ObjectId')) out.push(v);
    else if (Array.isArray(v)) for (const e of v) if (e && typeof e === 'object' && Object.hasOwn(e, 'objectId')) out.push(e.objectId);
  }
  return out;
}
/** Every remote object a command names is of an isolate and context this connection was handed
 *  an object of, on its session (see the top). Each one named is used: it becomes the newest. */
function objectsOk(p, m, st) {
  const keys = objectIdsOf(p).map((id) => { const w = objectWorld(id); return w ? objectKey(m.sessionId, w) : null; });
  if (!keys.every((k) => k !== null && st.objects.has(k))) return false;
  for (const k of keys) remember(st.objects, k, true);
  return true;
}
/** The commands whose answer may hand the client remote objects: each one ran in a context the
 *  checks above let it name, or the page's own main world. */
const OBJECT_ANSWERS = new Set(['Runtime.evaluate', 'Runtime.callFunctionOn', 'Runtime.awaitPromise', 'Runtime.getProperties',
  'Runtime.queryObjects', 'Runtime.runScript', 'Runtime.compileScript', 'Runtime.getExceptionDetails', 'DOM.resolveNode',
  'DOMDebugger.getEventListeners']);
/** Calls `f` with every remote object id in `v` (a message's params or result), at most 8 deep. */
function eachObjectId(v, f, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 8) return;
  if (Array.isArray(v)) { for (const e of v) eachObjectId(e, f, depth + 1); return; }
  for (const k of Object.keys(v)) {
    if (k === 'objectId' && typeof v[k] === 'string') f(v[k]);
    else eachObjectId(v[k], f, depth + 1);
  }
}
/** The contexts a session was told of end (Runtime.executionContextsCleared, Runtime.disable, a detach). */
function forgetContexts(st, sessionId) {
  const prefix = key(sessionId, '');
  for (const k of [...st.contexts.keys()]) if (k.startsWith(prefix)) st.contexts.delete(k);
}
/** The objects a session was handed in a context that ended (`context`), or in all of them
 *  (executionContextsCleared, a detach): their ids name nothing any more. */
function forgetObjects(st, sessionId, context) {
  const prefix = key(sessionId, ''), suffix = context === undefined ? '' : `.${context}`;
  for (const k of [...st.objects.keys()]) if (k.startsWith(prefix) && k.endsWith(suffix)) st.objects.delete(k);
}
const knownContext = (st, sessionId, id) => id !== undefined && st.contexts.has(key(sessionId, id));
/** Whether every document change of this session reaches the filter as executionContextsCleared:
 *  the client has Runtime on, and Page on unless the target is a worker (which keeps its one). */
function watched(st, sessionId, sessions) {
  const t = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
  return st.domains.has(key(sessionId, 'Runtime')) && ((!!t && /worker$/.test(String(t.type))) || st.domains.has(key(sessionId, 'Page')));
}

/** Every context a command names is one this connection was told of on its session (see the top);
 *  an addBinding by world name never names an extension's world. */
function contextsOk(method, p, m, st, sessions) {
  for (const name of CONTEXT_PARAMS.get(method) || []) {
    if (p[name] === undefined) continue;
    if (name === 'uniqueContextId' ? !st.uniqueContexts.has(String(p[name])) : !knownContext(st, m.sessionId, p[name]) || !watched(st, m.sessionId, sessions)) return false;
  }
  return !(method === 'Runtime.addBinding' && typeof p.executionContextName === 'string' && st.extensionWorlds.has(p.executionContextName));
}

/** A target a client may act in: the browser, or a web page, frame or worker on the public web
 *  (or blank, inline data, a srcdoc frame, a blob of a public page). */
const ACTIVE_TYPES = new Set(['browser', 'tab', 'page', 'iframe', 'worker', 'shared_worker', 'service_worker']);
function webTarget(t) {
  if (!t || typeof t.type !== 'string' || !ACTIVE_TYPES.has(t.type)) return false;
  if (t.type === 'browser' || t.url === '') return true;
  if (typeof t.url !== 'string') return false;
  if (/^about:(?:blank|srcdoc)(?:[?#]|$)/i.test(t.url)) return true;
  const u = parse(t.url);
  if (!u) return false;
  if (u.protocol === 'data:') return true;
  if (u.protocol === 'blob:') { const inner = parse(u.pathname); return !!inner && publicHttp(inner); }
  return publicHttp(u);
}
/** What a session on any other target may still send: its release from the start pause. */
const ON_CLOSED = new Set(['Runtime.runIfWaitingForDebugger']);

const REFUSED = 'this browser was created with cdp_access "restricted"';
const answer = (id, sessionId, code, message) =>
  JSON.stringify({ id, error: { code, message }, ...(typeof sessionId === 'string' ? { sessionId } : {}) });

/** Methods no policy forwards, whatever it lists, with the reason their refusal names: the ones
 *  that turn certificate validation off for the browser or answer a certificate error. */
const CERTS = 'certificate validation stays on, so no one on the network path can read this browser\'s HTTPS traffic or the cookies it carries';
const NEVER = new Map(['setIgnoreCertificateErrors', 'setOverrideCertificateErrors', 'handleCertificateError'].map((x) => [`Security.${x}`, CERTS]));

/** What a connection may send: exact methods, parameter checks, and the reason a refusal names.
 *  This file's own is the restricted browser's; a live link's view and control scopes are
 *  narrower ones built from the same parts (apps/api/src/browsers/liveScope.ts). */
const RESTRICTED = { methods: METHODS, checks: CHECKS, refused: REFUSED };

/** One client message: what goes on to Chromium, or the error the client gets instead.
 *  `sessions`: this connection's sessions as their attach announced them (sessionId -> target);
 *  `st`: the rest of what the connection has seen (newState); `policy`: what it may send, this
 *  file's RESTRICTED or a live link's scope, whose `webTarget` (if any) replaces the one here. */
function command(text, sessions, st = newState(sessions), policy = RESTRICTED) {
  const isWeb = policy.webTarget || webTarget;
  let m;
  try { m = JSON.parse(text); } catch { return { reply: answer(0, undefined, -32700, 'Message is not valid JSON') }; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { reply: answer(0, undefined, -32600, 'Message must be an object') };
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  if (id !== m.id) return { reply: answer(0, m.sessionId, -32600, "Message must have an integer 'id' property") };
  if (typeof m.method !== 'string') return { reply: answer(id, m.sessionId, -32600, "Message must have a string 'method' property") };
  if (m.method === GENERATION_METHOD && policy === RESTRICTED) {
    return { reply: JSON.stringify({ id, result: { generation: GENERATION }, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}) }) };
  }
  if (NEVER.has(m.method)) return { reply: answer(id, m.sessionId, -32601, `${m.method} is refused: ${NEVER.get(m.method)}: ${policy.refused}`) };
  if (!policy.methods.has(m.method)) return { reply: answer(id, m.sessionId, -32601, `${m.method} is refused: ${policy.refused}`) };
  if (m.sessionId !== undefined) {
    const t = typeof m.sessionId === 'string' ? sessions.get(m.sessionId) : undefined;
    // An object is not stringified: a deeply nested one would throw before the nesting guard below (#4115).
    if (!t) return { reply: answer(id, m.sessionId, -32001, `No session ${m.sessionId !== null && typeof m.sessionId === 'object' ? 'object' : JSON.stringify(m.sessionId)} on this connection`) };
    // As this connection last heard (attach, its own navigation events), where its main frame is
    // going, and the target as the discovery session sees it now: any one of them closes it.
    const now = t.targetId !== undefined ? st.targets.get(t.targetId) : undefined;
    const going = t.pending !== undefined ? { type: t.type, url: t.pending } : undefined;
    const closed = !isWeb(t) ? t : going && !isWeb(going) ? going : now && !isWeb(now) ? now : null;
    if (closed && !ON_CLOSED.has(m.method)) {
      return { reply: answer(id, m.sessionId, -32601, `${m.method} is refused on ${closed.url || closed.type}, which is not a web page: ${policy.refused}`) };
    }
    if (PAGE_READS.has(m.method) && t.navigating > Date.now()) {
      return { reply: answer(id, m.sessionId, -32000, `${m.method} is refused while this page navigates; ask again once it has: ${policy.refused}`) };
    }
  }
  const p = m.params === undefined ? {} : m.params;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { reply: answer(id, m.sessionId, -32602, "'params' must be an object") };
  // A private context's targets and the context itself do not exist for a client (header).
  if (privateTarget(st, p.targetId)) return { reply: answer(id, m.sessionId, -32602, 'No target with given id found') };
  if (privateContext(p.browserContextId)) return { reply: answer(id, m.sessionId, -32602, 'Failed to find browser context for id ' + p.browserContextId) };
  const check = policy.checks.get(m.method);
  // A message nested deeper than the stack goes no further: the parameter walks below recurse (#4115).
  let ok = true, contextsFine = true, objectsFine = true;
  try {
    ok = !check || check(p, m, st);
    contextsFine = !CONTEXT_PARAMS.has(m.method) || contextsOk(m.method, p, m, st, sessions);
    objectsFine = objectsOk(p, m, st);
  } catch (e) { if (e instanceof RangeError) return { reply: answer(id, m.sessionId, -32600, 'the message is nested too deeply') }; throw e; }
  if (!ok) return { reply: answer(id, m.sessionId, -32602, `${m.method} with these parameters is refused: ${policy.refused}`) };
  if (!contextsFine) {
    return { reply: answer(id, m.sessionId, -32602, `${m.method} names an execution context this connection was not told of: ${policy.refused}`) };
  }
  if (!objectsFine) {
    return { reply: answer(id, m.sessionId, -32602, `${m.method} names a remote object of an execution context this connection was not handed one of: ${policy.refused}`) };
  }
  if (m.method === 'Page.createIsolatedWorld') remember(st.isolatedAsks, key(m.sessionId, id), true);
  else if (OBJECT_ANSWERS.has(m.method)) remember(st.objectAsks, key(m.sessionId, id), true);
  const [domain, verb] = m.method.split('.');
  if ((domain === 'Runtime' || domain === 'Page') && verb === 'enable') st.domains.add(key(m.sessionId, domain));
  else if ((domain === 'Runtime' || domain === 'Page') && verb === 'disable') {
    // Without it no executionContextsCleared may come: the contexts it was told of are forgotten.
    st.domains.delete(key(m.sessionId, domain));
    forgetContexts(st, m.sessionId);
  }
  if (m.method === 'Browser.setDownloadBehavior') {
    // Pinned: a client's path (Playwright sends one of its own machine's) is replaced, and files
    // are named by Chromium's GUID, which the CDP proxy renames to the site's name, numbered when
    // it is taken (cdp-proxy.cjs part 4): Chromium's own "allow" writes over a file of that name.
    if (p.behavior === 'allow' || p.behavior === 'allowAndName') { p.behavior = 'allowAndName'; p.downloadPath = DOWNLOAD_DIR; } else delete p.downloadPath;
    m.params = p;
  } else if (m.method === 'Page.getNavigationHistory') remember(st.asked, key(m.sessionId, id), HISTORY);
  else if (m.method === 'Target.createBrowserContext') remember(st.asked, key(m.sessionId, id), CONTEXT);
  else if (SETTLES.has(m.method)) st.paused.delete(key(m.sessionId, p.requestId));
  // Deeply nested params make JSON.stringify throw a RangeError (stack depth): refused, never thrown.
  let out;
  try { out = JSON.stringify(m); } catch { return { reply: answer(id, m.sessionId, -32600, 'the message is nested too deeply') }; }
  return { forward: out };
}

/** One Chromium answer to a command whose answer this connection waits to read (st.asked): a
 *  Page.getNavigationHistory's entries become the ones that session may step to, and a
 *  Target.createBrowserContext's context one a tab may open in. Any other answer is left alone. */
function historyAnswer(text, st) {
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (!m || typeof m !== 'object' || !Number.isSafeInteger(m.id)) return;
  const k = key(m.sessionId, m.id), kind = st.asked.get(k);
  if (kind === undefined) return;
  st.asked.delete(k);
  if (kind === CONTEXT) {
    const c = m.result && m.result.browserContextId;
    if (typeof c === 'string') remember(st.browserContexts || CONTEXTS, c, 1);
    return;
  }
  const entries = m.result && Array.isArray(m.result.entries) ? m.result.entries : [];
  st.history.set(typeof m.sessionId === 'string' ? m.sessionId : '', new Map(entries.map((e) => [e && e.id, e && e.url])));
}

/** Events of what a context's script made, and where they say which context: passed only from a
 *  context the client was told of, each remote object in them of that session's known contexts. */
const CONTEXT_EVENTS = new Map([
  ['Runtime.consoleAPICalled', (p) => p.executionContextId],
  ['Runtime.exceptionThrown', (p) => (p.exceptionDetails ? p.exceptionDetails.executionContextId : undefined)],
  ['Runtime.inspectRequested', (p) => (p.executionContextId !== undefined ? p.executionContextId : (objectWorld(p.object && p.object.objectId) || {}).context)],
  ['Runtime.bindingCalled', (p) => p.executionContextId],
]);
/** Events that may carry a remote object beside other news: an object of an unknown context is taken out. */
const OBJECT_EVENTS = new Set(['Log.entryAdded', 'WebMCP.toolResponded']);
/** Removes, in place, every remote object (an object with an objectId) whose context `ok` refuses. */
function dropObjects(v, ok, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 8) return;
  const bad = (x) => x && typeof x === 'object' && !Array.isArray(x) && Object.hasOwn(x, 'objectId') && !ok(x.objectId);
  if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) if (bad(v[i])) v.splice(i, 1); else dropObjects(v[i], ok, depth + 1); return; }
  for (const k of Object.keys(v)) if (bad(v[k])) delete v[k]; else dropObjects(v[k], ok, depth + 1);
}

const SCRUBBED = /^(?:Network|Fetch|Audits)\./;
const HEADERS = new Set(['cookie', 'set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']);
const KEYS = new Set([...HEADERS, 'cookies', 'associatedcookies', 'blockedcookies', 'exemptedcookies', 'rawcookieline', 'cookieline',
  'headerstext', 'requestheaderstext', 'postdata', 'postdataentries']);
/** Methods whose events this filter changes or records (event); the relay reads every message,
 *  these name the ones that matter. */
const NEEDLES = ['Network.', 'Fetch.', 'Audits.', 'Target.', 'Page.frame', 'Page.navigatedWithinDocument', 'Runtime.executionContext', 'executionContextId',
  'Runtime.consoleAPICalled', 'Runtime.exceptionThrown', 'Runtime.inspectRequested', 'Runtime.bindingCalled', 'Log.entryAdded', 'WebMCP.toolResponded', 'objectId'];
/** An execution context of an extension: a content script's world, or an extension page. */
const extensionContext = (c) => !!c && typeof c.origin === 'string' && /^chrome-extension:/i.test(c.origin);
/** The main frame's navigation events, as the client's own session reports them. */
const NAV_START = new Set(['Page.frameStartedNavigating', 'Page.frameRequestedNavigation']);
const NAV_END = new Set(['Page.frameNavigated', 'Page.frameStoppedLoading', 'Page.navigatedWithinDocument']);

/** Removes, in place and at any depth, the keys above and the {name, value} header entries named above. */
function scrub(v) {
  if (Array.isArray(v)) {
    for (let i = v.length - 1; i >= 0; i--) {
      const e = v[i];
      if (e && typeof e === 'object' && typeof e.name === 'string' && HEADERS.has(e.name.toLowerCase())) v.splice(i, 1);
      else scrub(e);
    }
  } else if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) if (KEYS.has(k.toLowerCase())) delete v[k]; else scrub(v[k]);
  }
}

/** Action speed (flags.browser_action_speed, PT_BROWSER_ACTION_SPEED): whether a Chromium message
 *  is a data-only answer, `{"id":<n>,"result":{"data":"<base64>"}[,"sessionId":"<id>"]}`: what a
 *  screenshot, a PDF page or a screencast still comes back as, megabytes of base64 that event()
 *  would parse and write out again unchanged. Nothing in such an answer is a target, a context or a
 *  remote object (the things event() cuts or tracks): its only value is one base64 string, which
 *  has no quote in it, and nothing follows it but the session id. Any other message (an event, an
 *  answer with another key, anything off by one byte) is read as before, and so is an answer this
 *  filter waits for (historyAnswer: the relay checks that first), and an answer on a session in
 *  `hidden` (a private target's, which privateMessage drops whatever it holds). */
function answerPassesAsIs(payload, hidden) {
  const head = '{"id":';
  if (payload.length < 32) return false;
  for (let k = 0; k < head.length; k++) if (payload[k] !== head.charCodeAt(k)) return false;
  let i = head.length;
  while (i < payload.length && i < 24 && payload[i] >= 0x30 && payload[i] <= 0x39) i++;
  if (i === head.length) return false;
  const mid = ',"result":{"data":"';
  for (let k = 0; k < mid.length; k++) if (payload[i + k] !== mid.charCodeAt(k)) return false;
  const from = i + mid.length;
  const q = payload.indexOf(0x22, from);
  if (q < 0) return false;
  // One plain string up to that quote: no escape in it (a backslash could hide the quote's end).
  const bs = payload.indexOf(0x5c, from);
  if (bs >= 0 && bs < q) return false;
  // What may follow the string: '}}', or '},"sessionId":"<1-64>"}' (81 bytes at most).
  if (payload.length - q > 82) return false;
  const t = /^\}\}$|^\},"sessionId":"([A-Za-z0-9]{1,64})"\}$/.exec(payload.subarray(q + 1).toString('latin1'));
  return !!t && !(t[1] !== undefined && hidden && hidden.has(t[1]));
}

/** The relay's fast path (fastAnswers): a Chromium message goes to the client unread only while this
 *  connection waits to read no answer (a history step's, its own commands', an isolated world's, a
 *  remote object's) and the message is a data-only answer on no hidden session (answerPassesAsIs).
 *  Every message it passes is one event() hands back unchanged with the same state
 *  (cdp-filter-action-speed.test.ts holds it to that with the state filled in). */
function passesUnread(payload, st) {
  return !st.asked.size && !st.own.size && !st.objectAsks.size && !st.isolatedAsks.size && answerPassesAsIs(payload, st.hiddenSessions);
}

/** A Chromium message about a private context (header): null to drop it, a cut answer's text,
 *  or undefined for a message this has nothing to do with. An attach Chromium made for this
 *  connection to a private target is released and detached through st.outbox. */
function privateMessage(m, st) {
  if (m.id !== undefined && st.own.delete(key(m.sessionId, m.id))) return null;
  if (typeof m.sessionId === 'string' && st.hiddenSessions.has(m.sessionId)) return null;
  const p = m.params && typeof m.params === 'object' ? m.params : null;
  if (typeof m.method === 'string' && p && m.method.startsWith('Target.')) {
    const t = p.targetInfo;
    if (t && typeof t === 'object' && (privateContext(t.browserContextId) || st.hidden.has(t.targetId))) {
      if (typeof t.targetId === 'string') keep(st.hidden, t.targetId);
      if (m.method === 'Target.attachedToTarget' && typeof p.sessionId === 'string') {
        st.hiddenSessions.add(p.sessionId);
        // A window the login's page opens (a page with an opener) is only detached: the header.
        if (p.waitingForDebugger && !(t.type === 'page' && t.openerId)) st.outbox.push({ method: 'Runtime.runIfWaitingForDebugger', params: {}, sessionId: p.sessionId });
        st.outbox.push({ method: 'Target.detachFromTarget', params: { sessionId: p.sessionId }, sessionId: m.sessionId });
      }
      return null;
    }
    if ((m.method === 'Target.targetDestroyed' || m.method === 'Target.targetCrashed') && st.hidden.has(p.targetId)) return null;
    if (m.method === 'Target.detachedFromTarget' && st.hiddenSessions.delete(p.sessionId)) return null;
    return undefined;
  }
  // Any other event that names a private target (by its id, or its main frame's, which is the same)
  // or a private context goes no further: an origin guard's, a download's, whatever its domain.
  if (typeof m.method === 'string' && p && (privateContext(p.browserContextId) || privateTarget(st, p.targetId) || privateTarget(st, p.frameId))) return null;
  // Answers are cut by their shape, never by which command this connection says it sent: a
  // client that reuses one id for two commands cannot get an uncut list past it.
  if (m.id === undefined || !m.result || typeof m.result !== 'object') return undefined;
  const r = m.result;
  const isPrivate = (t) => !!t && typeof t === 'object' && (privateContext(t.browserContextId) || st.hidden.has(t.targetId));
  let cut = false;
  if (Array.isArray(r.targetInfos)) {
    const kept = r.targetInfos.filter((t) => {
      const mine = isPrivate(t);
      if (mine && typeof t.targetId === 'string') keep(st.hidden, t.targetId);
      return !mine;
    });
    if (kept.length !== r.targetInfos.length) { r.targetInfos = kept; cut = true; }
  }
  if (Array.isArray(r.browserContextIds)) {
    const kept = r.browserContextIds.filter((c) => !privateContext(c));
    if (kept.length !== r.browserContextIds.length) { r.browserContextIds = kept; cut = true; }
  }
  if (r.targetInfo && isPrivate(r.targetInfo)) {
    if (typeof r.targetInfo.targetId === 'string') keep(st.hidden, r.targetInfo.targetId);
    return JSON.stringify({ id: m.id, error: { code: -32602, message: 'No target with given id found' }, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}) });
  }
  if (typeof r.browserContextId === 'string' && privateContext(r.browserContextId)) {
    return JSON.stringify({ id: m.id, error: { code: -32602, message: 'Failed to find browser context' }, ...(typeof m.sessionId === 'string' ? { sessionId: m.sessionId } : {}) });
  }
  return cut ? JSON.stringify(m) : undefined;
}

/** One Chromium message: the same text, a scrubbed text, or null to drop it. A session's attach
 *  and detach are recorded in `sessions` on the way (Chromium announces every session of a flat
 *  connection, before the answer that names it), and so is a target's move to another URL when
 *  this connection discovers targets, and the URL of each request Fetch pauses. */
function event(text, sessions, st = newState(sessions)) {
  let m;
  try { m = JSON.parse(text); } catch { return text; }
  if (!m || typeof m !== 'object') return text;
  const hidden = privateMessage(m, st);
  if (hidden !== undefined) return hidden;
  if (typeof m.method !== 'string') {
    // The answer to a Page.createIsolatedWorld this connection asked for: a world it may name.
    if (Number.isSafeInteger(m.id) && st.isolatedAsks.delete(key(m.sessionId, m.id)) && m.result && m.result.executionContextId !== undefined) {
      remember(st.contexts, key(m.sessionId, m.result.executionContextId), true);
    }
    // The answer to a command of OBJECT_ANSWERS: the remote objects it hands over may be named back.
    if (Number.isSafeInteger(m.id) && st.objectAsks.size && st.objectAsks.delete(key(m.sessionId, m.id)) && m.result) {
      eachObjectId(m.result, (id) => { const w = objectWorld(id); if (w) remember(st.objects, objectKey(m.sessionId, w), true); });
    }
    return text;
  }
  const p = m.params && typeof m.params === 'object' ? m.params : {};
  if (m.method === 'Runtime.executionContextCreated' && p.context) {
    const c = p.context;
    if (extensionContext(c)) { if (typeof c.name === 'string' && c.name) st.extensionWorlds.add(c.name); return null; }
    remember(st.contexts, key(m.sessionId, c.id), true);
    if (typeof c.uniqueId === 'string') remember(st.uniqueContexts, c.uniqueId, true);
    return text;
  }
  // The end of a context the client was never told of (an extension's world) is not news to it
  // either; one it was told of is forgotten, and so is every one when they are cleared.
  if (m.method === 'Runtime.executionContextDestroyed') {
    if (!knownContext(st, m.sessionId, p.executionContextId)) return null;
    st.contexts.delete(key(m.sessionId, p.executionContextId));
    forgetObjects(st, m.sessionId, p.executionContextId);
    return text;
  }
  if (m.method === 'Runtime.executionContextsCleared') { forgetContexts(st, m.sessionId); forgetObjects(st, m.sessionId); return text; }
  if (CONTEXT_EVENTS.has(m.method)) {
    if (!knownContext(st, m.sessionId, CONTEXT_EVENTS.get(m.method)(p))) return null;
    const ids = [];
    eachObjectId(p, (id) => ids.push(id));
    const worlds = ids.map(objectWorld);
    if (worlds.some((w) => !w || !knownContext(st, m.sessionId, w.context))) return null;
    for (const w of worlds) remember(st.objects, objectKey(m.sessionId, w), true);
    return text;
  }
  if (OBJECT_EVENTS.has(m.method)) {
    let changed = false;
    dropObjects(p, (id) => { const w = objectWorld(id); const ok = !!w && knownContext(st, m.sessionId, w.context); changed = changed || !ok; return ok; });
    return changed ? JSON.stringify(m) : text;
  }
  if (m.method === 'Target.attachedToTarget' && typeof p.sessionId === 'string') {
    const t = p.targetInfo || {};
    sessions.set(p.sessionId, { targetId: t.targetId, type: t.type, url: t.url });
    return text;
  }
  if (m.method === 'Target.targetInfoChanged' && p.targetInfo) {
    const t = p.targetInfo;
    for (const s of sessions.values()) if (s.targetId !== undefined && s.targetId === t.targetId) { s.type = t.type; s.url = t.url; }
    return text;
  }
  if (m.method === 'Target.detachedFromTarget' && typeof p.sessionId === 'string') {
    sessions.delete(p.sessionId); st.history.delete(p.sessionId); forgetContexts(st, p.sessionId); forgetObjects(st, p.sessionId);
    st.domains.delete(key(p.sessionId, 'Runtime')); st.domains.delete(key(p.sessionId, 'Page'));
    return text;
  }
  if (m.method === 'Target.receivedMessageFromTarget') return null;
  if (NAV_START.has(m.method) || NAV_END.has(m.method)) {
    // A session's own main frame (its frame id is the target's): judged by where it is going as
    // soon as it starts, and its page reads held until the navigation ends.
    const t = typeof m.sessionId === 'string' ? sessions.get(m.sessionId) : undefined;
    const frameId = p.frame ? p.frame.id : p.frameId;
    if (t && frameId !== undefined && frameId === t.targetId) {
      if (NAV_START.has(m.method)) {
        if (typeof p.url === 'string') t.pending = p.url;
        t.navigating = Date.now() + NAV_SETTLE_MS;
      } else {
        if (m.method === 'Page.frameNavigated' && typeof p.frame.url === 'string') t.url = p.frame.url;
        t.pending = undefined; t.navigating = 0;
      }
    }
    return text;
  }
  if (!SCRUBBED.test(m.method)) return text;
  if (m.method === 'Fetch.requestPaused' && p.request) remember(st.paused, key(m.sessionId, p.requestId), p.request.url);
  else if (m.method === 'Network.requestWillBeSent' && p.request) remember(st.requests, key(m.sessionId, p.requestId), p.request.url);
  else if (m.method === 'Network.responseReceived' && p.response) remember(st.requests, key(m.sessionId, p.requestId), p.response.url);
  scrub(m.params);
  return JSON.stringify(m);
}

/**
 * Every target's current type and URL, from a discovery session of this connection's own on
 * Chromium's browser target (Target.setDiscoverTargets reports each target and each move to
 * another URL; a session a client attached is told neither). `onReady` once the targets that
 * exist are known; `onLost` if the session cannot be had or ends.
 */
function watchTargets(port, onReady, onLost) {
  const targets = new Map();
  let ws = null, done = false;
  const lost = (why) => { if (done) return; done = true; try { if (ws) ws.close(); } catch { /* closing */ } onLost(why); };
  browserPathOf(port).then((path) => {
    if (done) return;
    if (!path) return lost('Chromium named no browser target');
    ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Target.setDiscoverTargets', params: { discover: true, filter: [{}] } }));
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      if (m.id === 1) return m.error ? lost('Chromium refused target discovery') : onReady();
      const t = m.params && m.params.targetInfo;
      // Whether it is a private context's, read once: a context is named before anything is made in it.
      if ((m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') && t) {
        const was = targets.get(t.targetId);
        targets.set(t.targetId, { type: t.type, url: t.url, private: was ? was.private : privateContext(t.browserContextId) });
      }
      else if (m.method === 'Target.targetDestroyed' && m.params) targets.delete(m.params.targetId);
    };
    ws.onerror = () => {};
    ws.onclose = () => lost('the target watch closed');
  });
  return { targets, close: () => { done = true; try { if (ws) ws.close(); } catch { /* closing */ } } };
}

/** Chromium's browser target path (/devtools/browser/<id>, new at every Chromium start), or null. */
function browserPathOf(port) {
  return new Promise((resolve) => {
    const g = http.get({ host: '127.0.0.1', port, path: '/json/version', timeout: 5000 }, (r) => {
      let b = '';
      r.setEncoding('utf8');
      r.on('data', (d) => { b += d; });
      r.on('end', () => {
        try { resolve(/^ws:\/\/[^/]+(\/devtools\/browser\/[\w-]+)$/.exec(JSON.parse(b).webSocketDebuggerUrl)[1]); } catch { resolve(null); }
      });
    });
    g.on('error', () => resolve(null));
    g.on('timeout', () => { g.destroy(); resolve(null); });
  });
}

// ── the policy proof ────────────────────────────────────────────────────────

/** How long one proof may take before it counts as failed. */
const PROOF_MS = 10000;
/** What the proof asks Chromium to open: its own DevTools port and the guest's disk. */
const proofUrls = (port) => [`http://127.0.0.1:${port}/json/version`, 'file:///'];

/** A self-signed certificate for 127.0.0.1 and its key (PEM), made here: an ECDSA P-256 key and a
 *  minimal X.509 v3 certificate signed by it, valid for a day. What the proof's TLS server shows
 *  Chromium, so its tab gets a certificate warning page. No openssl in the guest, no key on disk. */
function selfSignedCert() {
  const crypto = require('crypto');
  // The key's secret from the kernel's pool, not OpenSSL's generator: a proxy started before its
  // template's image was taken (cdp-proxy.cjs prestart) carries that generator's state in every
  // browser made from the image, and key generation inside OpenSSL never reaches the proxy's
  // replacement draws (kernelRandom). A value outside the curve's order is drawn again.
  const ecdh = crypto.createECDH('prime256v1');
  for (;;) { try { ecdh.setPrivateKey(crypto.randomBytes(32)); break; } catch { /* not a valid P-256 scalar */ } }
  const pub = ecdh.getPublicKey(), b64 = (x) => Buffer.from(x).toString('base64url');
  const privateKey = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64(ecdh.getPrivateKey()), x: b64(pub.subarray(1, 33)), y: b64(pub.subarray(33)) } });
  const publicKey = crypto.createPublicKey(privateKey);
  const der = (tag, ...parts) => {
    const body = Buffer.concat(parts), n = body.length;
    return Buffer.concat([Buffer.from([tag]), Buffer.from(n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]), body]);
  };
  const hex = (h) => Buffer.from(h, 'hex');
  const ecdsaSha256 = der(0x30, hex('06082a8648ce3d040302'));
  const name = der(0x30, der(0x31, der(0x30, hex('0603550403'), der(0x0c, Buffer.from('pt-policy-proof')))));
  const utc = (d) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
  const serial = crypto.randomBytes(8); serial[0] &= 0x7f;
  const tbs = der(0x30,
    der(0xa0, der(0x02, hex('02'))), der(0x02, serial), ecdsaSha256, name,
    der(0x30, utc(new Date(Date.now() - 3600e3)), utc(new Date(Date.now() + 86400e3))), name,
    publicKey.export({ type: 'spki', format: 'der' }),
    // subjectAltName: IP 127.0.0.1, so the one thing wrong with it is who signed it.
    der(0xa3, der(0x30, der(0x30, hex('0603551d11'), der(0x04, der(0x30, der(0x87, hex('7f000001'))))))));
  const cert = der(0x30, tbs, ecdsaSha256, der(0x03, hex('00'), crypto.sign('sha256', tbs, privateKey)));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').replace(/.{64}/g, '$&\n')}\n-----END CERTIFICATE-----\n`;
  return { cert: pem, key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
}
/** A plain TCP server on 127.0.0.1, on a port the kernel picks (never one of the three the guest's
 *  network rules let Chromium reach): its URL, how many connections reached it, and close. */
function loopbackListener() {
  return new Promise((resolve, reject) => {
    let hits = 0;
    const s = require('net').createServer((c) => { hits++; c.destroy(); });
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}/`, hits: () => hits, close: () => s.close() }));
  });
}
/** How long the proof's TLS server waits for PROOF_PORT while something else holds it. */
const PROOF_BIND_MS = 2000;
/** A TLS server on 127.0.0.1 with a certificate no one signed (selfSignedCert): its URL, close, and
 *  how its port was bound ({ port, tries, inUse }). Only PROOF_PORT: it is one of the three ports the
 *  guest's network rules let Chromium reach (image.ts restrictedNetScript), so any other port would
 *  be refused to Chromium and fail the proof. While PROOF_PORT is in use (an earlier proof's server
 *  still closing) the bind is tried again every 50 ms for PROOF_BIND_MS, then fails; never another
 *  port. PT_PROOF_PORT=0 (a test without the rules) takes the port the kernel picks. */
function untrustedSite(port = PROOF_PORT, waitMs = PROOF_BIND_MS) {
  return new Promise((resolve, reject) => {
    const s = require('https').createServer(selfSignedCert(), (q, r) => r.end('untrusted'));
    s.on('tlsClientError', () => {});
    const end = Date.now() + waitMs;
    let tries = 0, inUse = false;
    const up = () => resolve({ url: `https://127.0.0.1:${s.address().port}/`, close: () => s.close(), bind: { port: s.address().port, tries, inUse } });
    const bind = () => { tries++; s.listen(port, '127.0.0.1', up); };
    s.on('error', (e) => {
      if (e && e.code === 'EADDRINUSE' && port && Date.now() < end) { inUse = true; setTimeout(bind, 50); return; }
      reject(Object.assign(e || new Error('the proof site could not listen'), { bind: { port, tries, inUse } }));
    });
    bind();
  });
}
/** On a certificate warning page: whether it offers a way past it ("true"/"false"), as its own
 *  script was told; anything else when the page is not one. */
const OVERRIDABLE = "typeof loadTimeData === 'object' && loadTimeData.valueExists('overridable') ? String(loadTimeData.getValue('overridable')) : 'no warning page'";

/**
 * The managed policy (image.ts restrictedPolicy) is the layer that keeps every page off file://,
 * Chromium's own pages and its DevTools port, and every certificate warning page closed; this
 * filter is defence in depth beside it. So no client gets through until this Chromium is seen to
 * enforce it: over a connection of the proxy's own, a hidden tab is sent to the DevTools port and
 * to file://, and both must come back blocked by policy; then to a loopback server of the proof's
 * own on a port the guest's network rules do not let through (image.ts restrictedNetScript), which
 * no connection may reach and whose navigation must fail; then to a TLS server of the proof's own
 * with a self-signed certificate, whose warning page must offer no way past it
 * (SSLErrorOverrideAllowed). The tab is closed after. True when proven. `opts.net` false leaves out
 * the network step, for a test guest that has no rules (a test's own wrapper of this file passes it;
 * the proxy never does).
 */
function provePolicy(port, path, opts = {}) {
  return new Promise((resolve) => {
    let ws = null, done = false, id = 0, targetId = null, site = null, local = null;
    const pend = new Map();
    // Each step's time in ms, and the step a failed proof stopped at, for one log line (opts.log).
    const t0 = Date.now(), steps = {};
    let at = t0, step = 'connect', bound = null;
    const took = (name) => { const now = Date.now(); steps[name] = now - at; at = now; };
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (opts.log) {
        const b = bound ? ` port=${bound.port} (tries ${bound.tries}, in use: ${bound.inUse ? 'yes' : 'no'})` : '';
        opts.log(`restricted CDP: policy proof ${ok ? 'passed' : `failed at ${step}`} in ${Date.now() - t0} ms: `
          + Object.entries(steps).map(([k, v]) => `${k}=${v}`).join(' ') + b);
      }
      if (site) site.close();
      if (local) local.close();
      try { if (targetId && ws.readyState === 1) ws.send(JSON.stringify({ id: ++id, method: 'Target.closeTarget', params: { targetId } })); } catch { /* closing */ }
      setTimeout(() => { try { ws.close(); } catch { /* closing */ } }, 100);
      resolve(ok);
    };
    const timer = setTimeout(() => { steps[`${step}_timeout`] = Date.now() - at; finish(false); }, PROOF_MS);
    const call = (method, params, sessionId) => new Promise((r) => {
      const i = ++id;
      pend.set(i, r);
      ws.send(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    try { ws = new WebSocket(`ws://127.0.0.1:${port}${path}`); } catch { return finish(false); }
    ws.onerror = () => {};
    ws.onclose = () => finish(false);
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(String(e.data)); } catch { return; }
      const r = m.id !== undefined && pend.get(m.id);
      if (r) { pend.delete(m.id); r(m); }
    };
    ws.onopen = async () => {
      try {
        took('connect');
        step = 'target';
        let t = await call('Target.createTarget', { url: 'about:blank', hidden: true, background: true });
        if (t.error) t = await call('Target.createTarget', { url: 'about:blank', background: true });
        targetId = t.result && t.result.targetId;
        step = 'attach';
        const a = targetId ? await call('Target.attachToTarget', { targetId, flatten: true }) : null;
        const s = a && a.result && a.result.sessionId;
        took('target');
        if (!s) return finish(false);
        call('Runtime.runIfWaitingForDebugger', {}, s);
        for (const [name, url] of [['devtools', proofUrls(port)[0]], ['file', proofUrls(port)[1]]]) {
          step = name;
          const r = await call('Page.navigate', { url }, s);
          took(name);
          if (!r.result || r.result.errorText !== 'net::ERR_BLOCKED_BY_ADMINISTRATOR') return finish(false);
        }
        if (opts.net !== false) {
          // The network rules: refused, the connection never reaches the server (net::ERR_CONNECTION_REFUSED).
          step = 'loopback';
          local = await loopbackListener();
          const r = await call('Page.navigate', { url: local.url }, s);
          took('loopback');
          if (local.hits() || !r.result || !r.result.errorText) return finish(false);
        }
        step = 'site';
        site = await untrustedSite().catch((e) => { bound = e && e.bind; throw e; });
        bound = site.bind;
        took('site');
        step = 'tls';
        const r = await call('Page.navigate', { url: site.url }, s);
        took('tls');
        if (!r.result || r.result.errorText !== 'net::ERR_CERT_AUTHORITY_INVALID') return finish(false);
        // The warning page's script has its settings once it has loaded.
        step = 'warning';
        let overridable = '';
        for (let i = 0; i < 40 && overridable !== 'true' && overridable !== 'false'; i++) {
          if (i) await new Promise((w) => setTimeout(w, 25));
          const e = await call('Runtime.evaluate', { expression: OVERRIDABLE, returnByValue: true }, s);
          overridable = e.result && e.result.result ? e.result.result.value : '';
        }
        took('warning');
        finish(overridable === 'false');
      } catch { finish(false); }
    };
  });
}

/** Proofs by Chromium instance (its browser target path). A failed one is forgotten, so the next
 *  client asks again; a restarted Chromium has a new path and is proven afresh. */
const proofs = new Map();
function policyProven(port, opts = {}) {
  return browserPathOf(port).then((path) => {
    if (!path) return false;
    let p = proofs.get(path);
    if (!p) {
      p = provePolicy(port, path, opts);
      proofs.set(path, p);
      p.then((ok) => { if (!ok) proofs.delete(path); });
    }
    return p;
  });
}

// ── the relay ───────────────────────────────────────────────────────────────

/** The ids of the filter's own commands (sendOwn in relay). */
const OWN_FIRST_ID = 1.9e9, OWN_LAST_ID = 2e9 - 1;
/** A client message larger than this closes the connection (Chromium's own limit is lower). */
const MAX_CLIENT_MESSAGE = 256 * 1024 * 1024;
const TEXT = 1, BINARY = 2, CLOSE = 8;

/** One frame, FIN set. A client frame carries a mask bit with an all-zero key, which leaves the
 *  payload as it is: the key guards browser caches on shared paths, and this hop is loopback. */
function frame(op, payload, masked) {
  const n = payload.length, m = masked ? 4 : 0;
  const h = Buffer.alloc((n < 126 ? 2 : n < 65536 ? 4 : 10) + m);
  h[0] = 0x80 | op;
  if (n < 126) h[1] = n;
  else if (n < 65536) { h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h[1] = 127; h.writeUInt32BE(Math.floor(n / 2 ** 32), 2); h.writeUInt32BE(n >>> 0, 6); }
  if (masked) h[1] |= 0x80;
  return [h, payload];
}

/** Reads frames off a byte stream and hands over each whole message (fragments joined) and
 *  each control frame. Chunks are joined only once a frame is complete, so a large frame is
 *  copied once. Throws on a frame it cannot take, which closes the connection. */
function reader(fromClient, onMessage, onControl) {
  let parts = [], have = 0, need = 2, head = null;
  let op = 0, chunks = [], size = 0, single = null;
  return (chunk) => {
    parts.push(chunk); have += chunk.length;
    while (have >= need) {
      const buf = parts.length === 1 ? parts[0] : Buffer.concat(parts, have);
      parts = [buf];
      if (!head) {
        const b0 = buf[0], b1 = buf[1];
        if (b0 & 0x70) throw new Error('a frame with RSV bits set (no extension was agreed)');
        if (fromClient !== !!(b1 & 0x80)) throw new Error(fromClient ? 'an unmasked client frame' : 'a masked server frame');
        let n = b1 & 0x7f, off = 2;
        if (n === 126) { if (have < 4) { need = 4; continue; } n = buf.readUInt16BE(2); off = 4; }
        else if (n === 127) {
          if (have < 10) { need = 10; continue; }
          const hi = buf.readUInt32BE(2);
          if (hi > 0x1fffff) throw new Error('a frame longer than 2^53 bytes');
          n = hi * 2 ** 32 + buf.readUInt32BE(6); off = 10;
        }
        if (fromClient) off += 4;
        if (fromClient && size + n > MAX_CLIENT_MESSAGE) throw new Error('a client message over the size limit');
        head = { b0, off, n };
        need = off + n;
        if (have < need) continue;
      }
      const raw = buf.subarray(0, need);
      const rest = buf.subarray(need);
      const { b0, off } = head;
      parts = rest.length ? [rest] : []; have = rest.length; need = 2; head = null;
      const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f;
      if (opcode >= 8) {
        if (!fin || raw.length - off > 125) throw new Error('a fragmented or long control frame');
        onControl(opcode, raw);
        continue;
      }
      const payload = raw.subarray(off);
      if (fromClient) {
        const k = raw.subarray(off - 4, off);
        for (let i = 0; i < payload.length; i++) payload[i] ^= k[i & 3];
      }
      if (opcode === 0) {
        if (!op) throw new Error('a continuation frame with no message');
        single = null;
      } else if (opcode === TEXT || opcode === BINARY) {
        if (op) throw new Error('a new message inside a fragmented one');
        op = opcode; single = raw;
      } else throw new Error(`an unknown opcode ${opcode}`);
      chunks.push(payload); size += payload.length;
      if (fin) {
        const whole = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
        const kind = op;
        op = 0; chunks = []; size = 0;
        onMessage(kind, whole, single);
        single = null;
      }
    }
  };
}

/** How long a connection waits for its discovery session (watchTargets) before it closes. */
const WATCH_START_MS = 10000;

/**
 * Joins a client socket and Chromium's (connected, the upgrade request already written, its
 * Sec-WebSocket-Extensions dropped) through the filter. `head` is what the client sent after its
 * upgrade request. Any error closes both sockets: nothing passes unfiltered. Until this Chromium
 * is proven to enforce the managed policy (policyProven), the client gets no handshake and none of
 * its messages go on; if the proof fails it gets a 503. No client message goes on before the
 * connection's discovery session knows every target either, and the connection ends with that
 * session. `opts.watch` and `opts.prove` stand in for watchTargets and policyProven (tests).
 */
function relay(client, upstream, head, log = () => {}, opts = {}) {
  let watch = null, watchTimer = null;
  const close = (why) => {
    if (why) log(`restricted CDP: closing a connection: ${why}`);
    clearTimeout(watchTimer);
    if (watch) watch.close();
    client.destroy(); upstream.destroy();
  };
  // Backpressure: a destination that buffers pauses its source until it drains.
  const send = (dst, src, bufs) => {
    if (dst.destroyed) return;
    dst.cork();
    let ok = true;
    for (const b of bufs) ok = dst.write(b) && ok;
    dst.uncork();
    if (!ok && !src.isPaused()) { src.pause(); dst.once('drain', () => src.resume()); }
  };

  const st = newState();
  // What this filter sends Chromium itself (a private target's release and detach): ids of its
  // own range, below the CDP proxy's (cdp-proxy.cjs FIRST_ID), whose answers never reach the client.
  let ownId = OWN_FIRST_ID;
  const sendOwn = () => {
    for (const c of st.outbox.splice(0)) {
      ownId = ownId < OWN_LAST_ID ? ownId + 1 : OWN_FIRST_ID;
      keep(st.own, key(c.sessionId, ownId));
      send(upstream, client, frame(TEXT, Buffer.from(JSON.stringify({ id: ownId, method: c.method, params: c.params, ...(typeof c.sessionId === 'string' ? { sessionId: c.sessionId } : {}) })), true));
    }
  };
  // Until Chromium's handshake answer has gone to the client, an answer of ours waits behind it.
  let open = false;
  const early = [];
  const toClient = (bufs) => { if (open) send(client, upstream, bufs); else early.push(...bufs); };

  // Client messages wait, in order, until the policy is proven and the discovery session is ready.
  let watching = false, policy = null, handshake = null;
  const held = [];
  const ready = () => watching && policy === true;
  const inOrder = (f) => { if (ready()) f(); else held.push(f); };
  const flush = () => {
    if (handshake && policy !== null) { const h = handshake; handshake = null; h(); }
    if (!ready()) return;
    try { for (const f of held.splice(0)) f(); } catch (e) { close(e.message); }
  };
  (opts.prove || policyProven)(opts.port || DEVTOOLS_PORT, { log }).then((ok) => ok === true, () => false).then((ok) => { policy = ok; flush(); });
  watch = (opts.watch || watchTargets)(opts.port || DEVTOOLS_PORT, () => {
    clearTimeout(watchTimer);
    watching = true;
    flush();
  }, (why) => close(`the target watch failed: ${why}`));
  st.targets = watch.targets;
  watchTimer = setTimeout(() => { if (!watching) close('the target watch did not start'); }, WATCH_START_MS);
  client.on('close', () => { clearTimeout(watchTimer); watch.close(); });
  upstream.on('close', () => { clearTimeout(watchTimer); watch.close(); });

  const fromClient = reader(true, (kind, payload) => inOrder(() => {
    const r = command(payload.toString('utf8'), st.sessions, st);
    if (r.forward !== undefined) send(upstream, client, frame(TEXT, Buffer.from(r.forward), true));
    else toClient(frame(TEXT, Buffer.from(r.reply), false));
  }), (opcode, raw) => inOrder(() => send(upstream, client, [raw])));

  // Every Chromium message is read as JSON and judged on the parsed object (event, historyAnswer),
  // text or binary frame alike: no decision rests on a search of the frame's bytes, so no JSON
  // escape changes one. A message that comes back as it went on goes as Chromium framed it.
  // With action speed (answerPassesAsIs), an answer this connection does not wait to read goes on
  // unread: event() hands every answer back as it came, so reading it only cost the time.
  const fromServer = reader(false, (kind, payload, single) => {
    if (opts.fastAnswers && passesUnread(payload, st)) return toClient(single ? [single] : frame(kind, payload, false));
    const text = payload.toString('utf8');
    if (st.asked.size) historyAnswer(text, st);
    const out = event(text, st.sessions, st);
    if (st.outbox.length) sendOwn();
    if (out === null) return;
    if (out !== text) return toClient(frame(TEXT, Buffer.from(out), false));
    toClient(single ? [single] : frame(kind, payload, false));
  }, (opcode, raw) => toClient([raw]));

  // Chromium's handshake answer goes on as it is, once it is known to agree to plain frames.
  let pending = Buffer.alloc(0), refused = false;
  // What Chromium sends after its answer while the client waits for the proof.
  const later = [];
  upstream.on('data', (d) => {
    try {
      if (open) return fromServer(d);
      if (handshake) { later.push(d); return; }
      if (refused) return;
      pending = Buffer.concat([pending, d]);
      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) { if (pending.length > 16384) close('an oversized handshake answer'); return; }
      const answerHead = pending.subarray(0, end + 4), rest = pending.subarray(end + 4);
      const text = answerHead.toString('latin1');
      // A refusal (no WebSocket): its answer as far as it came, and the connection ends.
      if (!/^HTTP\/1\.1 101 /.test(text)) { refused = true; send(client, upstream, [answerHead, rest]); client.end(); return; }
      if (/\r\nsec-websocket-extensions:/i.test(text)) return close('Chromium agreed to an extension');
      // The client hears Chromium's answer only once the policy is proven; a 503 if it is not.
      refused = true;
      handshake = () => {
        try {
          if (policy !== true) {
            log('restricted CDP: refusing a client: Chromium is not proven to enforce the restricted policy');
            if (!client.destroyed) client.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            upstream.destroy();
            return;
          }
          refused = false;
          send(client, upstream, [answerHead]);
          open = true;
          if (early.length) send(client, upstream, early.splice(0));
          if (rest.length) fromServer(rest);
          if (later.length) fromServer(Buffer.concat(later.splice(0)));
        } catch (e) { close(e.message); }
      };
      flush();
    } catch (e) { close(e.message); }
  });
  client.on('data', (d) => { try { fromClient(d); } catch (e) { close(e.message); } });
  if (head && head.length) { try { fromClient(head); } catch (e) { close(e.message); } }
}

module.exports = {
  relay, command, event, answerPassesAsIs, passesUnread, historyAnswer, newState, watchTargets, policyProven, provePolicy, webTarget, webUrl, publicHttpUrl, publicHttp,
  privateContext, METHODS, CHECKS, RESTRICTED, NEVER, NEEDLES, MAX_CLIENT_MESSAGE, DOWNLOAD_DIR, UPLOAD_DIR, DEVTOOLS_PORT, PRIVATE_DIR,
  selfSignedCert, untrustedSite, PROOF_BIND_MS, GENERATION, GENERATION_METHOD,
  CONTEXT_PARAMS, CONTEXT_EVENTS, OBJECT_EVENTS, OBJECT_ANSWERS, objectIdsOf,
  PROOF_PORT,
};
