// Restricted CDP: the frame filter the CDP proxy (cdp-proxy.cjs) puts between a client and
// Chromium for a browser created with cdp_access "restricted". The create writes this file into
// the guest (image.ts CDP_FILTER_FILE), root's, and the proxy loads it from there. A client can
// drive every page; it cannot read the browser's cookie jar or the guest's files through CDP.
//
// Two layers, and which one enforces what:
//   - Chromium's managed policy (image.ts restrictedPolicy) is the enforcing layer for where a
//     page can be: no file://, none of Chromium's own pages, nothing on its DevTools port on any
//     host, whoever sends the page there (a client, the page's own script, a redirect, a history
//     step). This filter does not answer a client until it has proven that policy in force on the
//     Chromium it fronts (policyProven: a hidden tab of its own sent to the DevTools port and to
//     file:// must come back blocked); unproven, every client gets a 503.
//   - This filter is the enforcing layer for which methods a client may call and what Chromium's
//     events carry (the allowlist, the parameter checks, the event scrubbing below). For where a
//     page is, it is defence in depth with known gaps: it learns of a page's own navigation, a
//     redirect or a script's history.back() only after the fact (from the client's session events
//     or from its discovery session), so a command can land on the new page before it hears; and
//     it checks destinations by name and address, so a public name that resolves to the guest's
//     loopback passes it (as page script can reach the guest's local ports anyway).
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
//   - the guest's files: DOM.setFileInputFiles and drag data with file paths (the profile's
//     cookie database is a file), and navigation to anything but the public web, data: and
//     about:blank (file://, chrome://, devtools://, view-source:);
//   - the guest itself: navigation, a new tab or a rewritten intercepted request may not go to a
//     loopback, private, link-local or guest address, a localhost name, or Chromium's DevTools
//     port on any host. A page on that port's origin could open tabs on file:// through its
//     /json/new and read what they load; the policy blocks those pages for any sender;
//   - resource bodies of anything but the public web: Page.getResourceContent and searchInResource
//     by the resource's own URL, Network.getResponseBody by the URL this session's Network events
//     gave the request (a request they never named is refused), Fetch's by the paused request's;
//     and none of a session's page reads while its main frame is navigating;
//   - drops of URL lists naming anything but web pages (a drop navigates the tab);
//   - downloads anywhere but one directory: Browser.setDownloadBehavior's path is replaced with
//     DOWNLOAD_DIR, so a download cannot land in the profile or anywhere a page loads from;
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
// DOMSnapshot, Input, Runtime and Emulation, which act inside the page only.
//
// Events (Chromium to client) of Network, Fetch and Audits lose every Cookie, Set-Cookie,
// Authorization and Proxy-Authorization header, the cookie lists of the ExtraInfo events
// (associatedCookies, blockedCookies, exemptedCookies), raw header text, a cookie issue's raw
// Set-Cookie line, and request bodies (postData). Target.receivedMessageFromTarget is dropped.
// Every other message passes as Chromium sent it.
//
// What it cannot stop: Runtime.evaluate reads what the page's own script can (document.cookie
// without httpOnly cookies, localStorage, a token in the page), and the client acts as the user
// for as long as it holds the URL.
//
// The relay terminates both WebSocket framings (RFC 6455). The proxy asks Chromium for no
// extension, so frames are never compressed; a 101 that names one closes the connection.

'use strict';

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
    + 'getFrameOwner getContainerForNode getQueryingDescendantsForContainer getAnchorElement',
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
  Security: 'disable enable setIgnoreCertificateErrors handleCertificateError setOverrideCertificateErrors',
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

/** What one connection has seen: its sessions (sessionId -> target as last announced, with a
 *  main-frame navigation in flight), the current state of every target (from its own discovery
 *  session, watchTargets), the history entries each session was shown, the requests Fetch paused
 *  and the requests the Network domain reported, each with its URL. */
const newState = (sessions = new Map()) => ({ sessions, targets: new Map(), history: new Map(), asked: new Map(), paused: new Map(), requests: new Map() });
const LIMIT = 16384;
const remember = (map, key, value) => { if (map.size >= LIMIT) map.delete(map.keys().next().value); map.set(key, value); };
const key = (sessionId, id) => `${typeof sessionId === 'string' ? sessionId : ''} ${id}`;

/** The Fetch commands that let a paused request go, after which its URL is forgotten. */
const SETTLES = new Set(['Fetch.continueRequest', 'Fetch.failRequest', 'Fetch.fulfillRequest', 'Fetch.continueResponse']);
/** Fetch.continueRequest: a URL it names must be public; a method, body or header change only
 *  on a request that goes to the public web (named here, or as Fetch paused it). A plain
 *  continue changes nothing and always goes on. */
function continueOk(p, m, st) {
  if (p.url !== undefined && !publicHttpUrl(p.url)) return false;
  if (p.url === undefined && p.method === undefined && p.postData === undefined && p.headers === undefined) return true;
  return publicHttpUrl(p.url !== undefined ? p.url : st.paused.get(key(m.sessionId, p.requestId)));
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

/** Allowed methods whose parameters could reach past the page; false refuses the call. */
const CHECKS = new Map([
  ['Page.navigate', (p) => webUrl(p.url)],
  ['Target.createTarget', (p) => webUrl(p.url)],
  ['Fetch.continueRequest', continueOk],
  // Only an entry this session was shown by Page.getNavigationHistory (what Playwright's and
  // Puppeteer's goBack and goForward send first), on a page Page.navigate could go to.
  ['Page.navigateToHistoryEntry', (p, m, st) => historyUrl(st.history.get(typeof m.sessionId === 'string' ? m.sessionId : '')?.get(p.entryId))],
  // Only flat sessions: a non-flat one carries its messages inside Target.sendMessageToTarget.
  ['Target.attachToTarget', (p) => p.flatten === true],
  ['Target.setAutoAttach', (p) => !p.autoAttach || p.flatten === true],
  // Drag data may name files by path, which the page could then read, or a file:// URL to drop.
  ['Input.dispatchDragEvent', dragOk],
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
  if (!policy.methods.has(m.method)) return { reply: answer(id, m.sessionId, -32601, `${m.method} is refused: ${policy.refused}`) };
  if (m.sessionId !== undefined) {
    const t = typeof m.sessionId === 'string' ? sessions.get(m.sessionId) : undefined;
    if (!t) return { reply: answer(id, m.sessionId, -32001, `No session ${JSON.stringify(m.sessionId)} on this connection`) };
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
  const check = policy.checks.get(m.method);
  if (check && !check(p, m, st)) return { reply: answer(id, m.sessionId, -32602, `${m.method} with these parameters is refused: ${policy.refused}`) };
  if (m.method === 'Browser.setDownloadBehavior') {
    // Pinned: a client's path (Playwright sends one of its own machine's) is replaced.
    if (p.behavior === 'allow' || p.behavior === 'allowAndName') p.downloadPath = DOWNLOAD_DIR; else delete p.downloadPath;
    m.params = p;
  } else if (m.method === 'Page.getNavigationHistory') remember(st.asked, key(m.sessionId, id), 1);
  else if (SETTLES.has(m.method)) st.paused.delete(key(m.sessionId, p.requestId));
  return { forward: JSON.stringify(m) };
}

/** One Chromium answer to a Page.getNavigationHistory this connection asked for: its entries
 *  become the ones that session may step to. Any other answer is left alone. */
function historyAnswer(text, st) {
  let m;
  try { m = JSON.parse(text); } catch { return; }
  if (!m || typeof m !== 'object' || !Number.isSafeInteger(m.id) || !st.asked.delete(key(m.sessionId, m.id))) return;
  const entries = m.result && Array.isArray(m.result.entries) ? m.result.entries : [];
  st.history.set(typeof m.sessionId === 'string' ? m.sessionId : '', new Map(entries.map((e) => [e && e.id, e && e.url])));
}

const SCRUBBED = /^(?:Network|Fetch|Audits)\./;
const HEADERS = new Set(['cookie', 'set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']);
const KEYS = new Set([...HEADERS, 'cookies', 'associatedcookies', 'blockedcookies', 'exemptedcookies', 'rawcookieline', 'cookieline',
  'headerstext', 'requestheaderstext', 'postdata', 'postdataentries']);
/** Methods whose events this filter changes or records (event); the relay reads every message,
 *  these name the ones that matter. */
const NEEDLES = ['Network.', 'Fetch.', 'Audits.', 'Target.', 'Page.frame', 'Page.navigatedWithinDocument'];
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

/** One Chromium message: the same text, a scrubbed text, or null to drop it. A session's attach
 *  and detach are recorded in `sessions` on the way (Chromium announces every session of a flat
 *  connection, before the answer that names it), and so is a target's move to another URL when
 *  this connection discovers targets, and the URL of each request Fetch pauses. */
function event(text, sessions, st = newState(sessions)) {
  let m;
  try { m = JSON.parse(text); } catch { return text; }
  if (!m || typeof m !== 'object' || typeof m.method !== 'string') return text;
  const p = m.params && typeof m.params === 'object' ? m.params : {};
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
    sessions.delete(p.sessionId); st.history.delete(p.sessionId);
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
      if ((m.method === 'Target.targetCreated' || m.method === 'Target.targetInfoChanged') && t) targets.set(t.targetId, { type: t.type, url: t.url });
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
/**
 * The managed policy (image.ts restrictedPolicy) is the layer that keeps every page off file://,
 * Chromium's own pages and its DevTools port; this filter is defence in depth beside it. So no
 * client gets through until this Chromium is seen to enforce it: over a connection of the proxy's
 * own, a hidden tab is sent to the DevTools port and to file://, and both must come back blocked
 * by policy. The tab is closed after. True when proven.
 */
function provePolicy(port, path) {
  return new Promise((resolve) => {
    let ws = null, done = false, id = 0, targetId = null;
    const pend = new Map();
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (targetId && ws.readyState === 1) ws.send(JSON.stringify({ id: ++id, method: 'Target.closeTarget', params: { targetId } })); } catch { /* closing */ }
      setTimeout(() => { try { ws.close(); } catch { /* closing */ } }, 100);
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), PROOF_MS);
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
        let t = await call('Target.createTarget', { url: 'about:blank', hidden: true, background: true });
        if (t.error) t = await call('Target.createTarget', { url: 'about:blank', background: true });
        targetId = t.result && t.result.targetId;
        const a = targetId ? await call('Target.attachToTarget', { targetId, flatten: true }) : null;
        const s = a && a.result && a.result.sessionId;
        if (!s) return finish(false);
        call('Runtime.runIfWaitingForDebugger', {}, s);
        for (const url of proofUrls(port)) {
          const r = await call('Page.navigate', { url }, s);
          if (!r.result || r.result.errorText !== 'net::ERR_BLOCKED_BY_ADMINISTRATOR') return finish(false);
        }
        finish(true);
      } catch { finish(false); }
    };
  });
}

/** Proofs by Chromium instance (its browser target path). A failed one is forgotten, so the next
 *  client asks again; a restarted Chromium has a new path and is proven afresh. */
const proofs = new Map();
function policyProven(port) {
  return browserPathOf(port).then((path) => {
    if (!path) return false;
    let p = proofs.get(path);
    if (!p) {
      p = provePolicy(port, path);
      proofs.set(path, p);
      p.then((ok) => { if (!ok) proofs.delete(path); });
    }
    return p;
  });
}

// ── the relay ───────────────────────────────────────────────────────────────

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
  (opts.prove || policyProven)(opts.port || DEVTOOLS_PORT).then((ok) => ok === true, () => false).then((ok) => { policy = ok; flush(); });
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
  const fromServer = reader(false, (kind, payload, single) => {
    const text = payload.toString('utf8');
    if (st.asked.size) historyAnswer(text, st);
    const out = event(text, st.sessions, st);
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
  relay, command, event, historyAnswer, newState, watchTargets, policyProven, provePolicy, webTarget, webUrl, publicHttpUrl, publicHttp,
  METHODS, CHECKS, RESTRICTED, NEEDLES, MAX_CLIENT_MESSAGE, DOWNLOAD_DIR, DEVTOOLS_PORT,
};
