// Restricted CDP: the frame filter the CDP proxy (cdp-proxy.cjs) puts between a client and
// Chromium for a browser created with cdp_access "restricted". The create writes this file into
// the guest (image.ts CDP_FILTER_FILE), root's, and the proxy loads it from there. A client can
// drive every page; it cannot read the browser's cookie jar or the guest's files through CDP.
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
//     cookie database is a file), and navigation to anything but http(s), data: and about:blank
//     (file://, chrome://, devtools://, view-source:);
//   - the browser's own pages: a session attached to a target that is not a web page, frame or
//     worker (chrome://newtab, the omnibox popup, an extension's worker) takes no command but
//     the release of a target paused at its start. Those pages run with powers no site has,
//     such as the password manager's. A target is judged by what it is when it is attached; a
//     web page cannot navigate itself to one of those, and the proxy starts a restricted
//     browser on about:blank, so no web page has one in its history either.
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

/** A page the browser may be sent to: the web, inline data, or a blank page. Chromium strips
 *  tabs and newlines from a URL, which cannot turn any of these into another scheme. */
const webUrl = (u) => u === undefined || u === '' || (typeof u === 'string' && /^(?:https?:|data:|about:blank(?:[?#]|$))/i.test(u));
/** Allowed methods whose parameters could reach past the page; false refuses the call. */
const CHECKS = new Map([
  ['Page.navigate', (p) => webUrl(p.url)],
  ['Target.createTarget', (p) => webUrl(p.url)],
  ['Fetch.continueRequest', (p) => p.url === undefined || (typeof p.url === 'string' && /^https?:/i.test(p.url))],
  // Only flat sessions: a non-flat one carries its messages inside Target.sendMessageToTarget.
  ['Target.attachToTarget', (p) => p.flatten === true],
  ['Target.setAutoAttach', (p) => !p.autoAttach || p.flatten === true],
  // Drag data may name files by path, which the page could then read.
  ['Input.dispatchDragEvent', (p) => !p.data || p.data.files === undefined || (Array.isArray(p.data.files) && !p.data.files.length)],
]);

/** A target a client may act in: the browser, or a web page, frame or worker. */
const ACTIVE_TYPES = new Set(['browser', 'tab', 'page', 'iframe', 'worker', 'shared_worker', 'service_worker']);
const webTarget = (t) => !!t && typeof t.type === 'string' && ACTIVE_TYPES.has(t.type)
  && (t.type === 'browser' || t.url === '' || (typeof t.url === 'string' && /^(?:https?:|data:|about:(?:blank|srcdoc)(?:[?#]|$)|blob:https?:)/i.test(t.url)));
/** What a session on any other target may still send: its release from the start pause. */
const ON_CLOSED = new Set(['Runtime.runIfWaitingForDebugger']);

const REFUSED = 'this browser was created with cdp_access "restricted"';
const answer = (id, sessionId, code, message) =>
  JSON.stringify({ id, error: { code, message }, ...(typeof sessionId === 'string' ? { sessionId } : {}) });

/** One client message: what goes on to Chromium, or the error the client gets instead.
 *  `sessions`: this connection's sessions as their attach announced them (sessionId -> target). */
function command(text, sessions) {
  let m;
  try { m = JSON.parse(text); } catch { return { reply: answer(0, undefined, -32700, 'Message is not valid JSON') }; }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return { reply: answer(0, undefined, -32600, 'Message must be an object') };
  const id = Number.isSafeInteger(m.id) ? m.id : 0;
  if (id !== m.id) return { reply: answer(0, m.sessionId, -32600, "Message must have an integer 'id' property") };
  if (typeof m.method !== 'string') return { reply: answer(id, m.sessionId, -32600, "Message must have a string 'method' property") };
  if (!METHODS.has(m.method)) return { reply: answer(id, m.sessionId, -32601, `${m.method} is refused: ${REFUSED}`) };
  if (m.sessionId !== undefined) {
    const t = typeof m.sessionId === 'string' ? sessions.get(m.sessionId) : undefined;
    if (!t) return { reply: answer(id, m.sessionId, -32001, `No session ${JSON.stringify(m.sessionId)} on this connection`) };
    if (!webTarget(t) && !ON_CLOSED.has(m.method)) {
      return { reply: answer(id, m.sessionId, -32601, `${m.method} is refused on ${t.url || t.type}, which is not a web page: ${REFUSED}`) };
    }
  }
  const p = m.params === undefined ? {} : m.params;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { reply: answer(id, m.sessionId, -32602, "'params' must be an object") };
  const check = CHECKS.get(m.method);
  if (check && !check(p)) return { reply: answer(id, m.sessionId, -32602, `${m.method} with these parameters is refused: ${REFUSED}`) };
  return { forward: JSON.stringify(m) };
}

const SCRUBBED = /^(?:Network|Fetch|Audits)\./;
const HEADERS = new Set(['cookie', 'set-cookie', 'set-cookie2', 'authorization', 'proxy-authorization']);
const KEYS = new Set([...HEADERS, 'cookies', 'associatedcookies', 'blockedcookies', 'exemptedcookies', 'rawcookieline', 'cookieline',
  'headerstext', 'requestheaderstext', 'postdata', 'postdataentries']);
/** Text that names none of these is no message this filter reads (base64 has no dot). */
const NEEDLES = ['Network.', 'Fetch.', 'Audits.', 'Target.'];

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
 *  connection, before the answer that names it). */
function event(text, sessions) {
  let m;
  try { m = JSON.parse(text); } catch { return text; }
  if (!m || typeof m !== 'object' || typeof m.method !== 'string') return text;
  const p = m.params && typeof m.params === 'object' ? m.params : {};
  if (m.method === 'Target.attachedToTarget' && typeof p.sessionId === 'string') {
    const t = p.targetInfo || {};
    sessions.set(p.sessionId, { type: t.type, url: t.url });
    return text;
  }
  if (m.method === 'Target.detachedFromTarget' && typeof p.sessionId === 'string') { sessions.delete(p.sessionId); return text; }
  if (m.method === 'Target.receivedMessageFromTarget') return null;
  if (!SCRUBBED.test(m.method)) return text;
  scrub(m.params);
  return JSON.stringify(m);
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

/**
 * Joins a client socket and Chromium's (connected, the upgrade request already written, its
 * Sec-WebSocket-Extensions dropped) through the filter. `head` is what the client sent after its
 * upgrade request. Any error closes both sockets: nothing passes unfiltered.
 */
function relay(client, upstream, head, log = () => {}) {
  const close = (why) => {
    if (why) log(`restricted CDP: closing a connection: ${why}`);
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

  const sessions = new Map();
  // Until Chromium's handshake answer has gone to the client, an answer of ours waits behind it.
  let open = false;
  const early = [];
  const toClient = (bufs) => { if (open) send(client, upstream, bufs); else early.push(...bufs); };

  const fromClient = reader(true, (kind, payload) => {
    const r = command(payload.toString('utf8'), sessions);
    if (r.forward !== undefined) send(upstream, client, frame(TEXT, Buffer.from(r.forward), true));
    else toClient(frame(TEXT, Buffer.from(r.reply), false));
  }, (opcode, raw) => send(upstream, client, [raw]));

  const fromServer = reader(false, (kind, payload, single) => {
    if (kind === TEXT && NEEDLES.some((n) => payload.includes(n))) {
      const text = payload.toString('utf8');
      const out = event(text, sessions);
      if (out === null) return;
      if (out !== text) return toClient(frame(TEXT, Buffer.from(out), false));
    }
    toClient(single ? [single] : frame(kind, payload, false));
  }, (opcode, raw) => toClient([raw]));

  // Chromium's handshake answer goes on as it is, once it is known to agree to plain frames.
  let pending = Buffer.alloc(0), refused = false;
  upstream.on('data', (d) => {
    try {
      if (open) return fromServer(d);
      if (refused) return;
      pending = Buffer.concat([pending, d]);
      const end = pending.indexOf('\r\n\r\n');
      if (end < 0) { if (pending.length > 16384) close('an oversized handshake answer'); return; }
      const answerHead = pending.subarray(0, end + 4), rest = pending.subarray(end + 4);
      const text = answerHead.toString('latin1');
      // A refusal (no WebSocket): its answer as far as it came, and the connection ends.
      if (!/^HTTP\/1\.1 101 /.test(text)) { refused = true; send(client, upstream, [answerHead, rest]); client.end(); return; }
      if (/\r\nsec-websocket-extensions:/i.test(text)) return close('Chromium agreed to an extension');
      send(client, upstream, [answerHead]);
      open = true;
      if (early.length) send(client, upstream, early.splice(0));
      if (rest.length) fromServer(rest);
    } catch (e) { close(e.message); }
  });
  client.on('data', (d) => { try { fromClient(d); } catch (e) { close(e.message); } });
  if (head && head.length) { try { fromClient(head); } catch (e) { close(e.message); } }
}

module.exports = { relay, command, event, webTarget, METHODS, CHECKS, NEEDLES, MAX_CLIENT_MESSAGE };
