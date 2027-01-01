// What the CDP proxy (cdp-proxy.cjs) runs in every page, frame and worker of the browser before
// any of its own script, for the parts of a fingerprint that no Chromium switch or CDP override
// reaches: navigator.deviceMemory and navigator.platform, the unmasked WebGL vendor and renderer,
// and the speech voices.
// Everything else is native (switches, Emulation.*), and is better for it: a property redefined
// here is something a careful page can find; one Chromium itself reports is not.
//
// One function, sent as its source: `(${ptStealth})(fp, inWorker)`. It leaves no global behind.
// The console is left native: no client's Runtime domain reaches Chromium (cdp-proxy.cjs part 4),
// so nothing serializes a console call's arguments, and a page sees the same with a client as
// without one. A browser created with console_events is the exception (the guard at the end).
// Each replaced function is registered so Function.prototype.toString answers for it as for the
// native one it replaced.

/* eslint-disable no-extend-native */
function ptStealth(fp, inWorker, workerHost) {
  'use strict';
  const g = globalThis;
  // What this script calls once the page runs, taken now, before any script of the page's: a page
  // that replaces Function.prototype.call, Reflect.apply, a WeakMap or Object method (or reads
  // the stack of an error thrown inside one of ours) is handed none of our functions, nor the
  // native ones they wrap. A property is read only when it is the object's own (hasOwn), so none
  // the page puts on Object.prototype is read either.
  const { apply } = Reflect, { getPrototypeOf, getOwnPropertyDescriptor: gopd, defineProperty, hasOwn } = Object;
  const wget = WeakMap.prototype.get, endsWith = String.prototype.endsWith, slice = Array.prototype.slice;
  const capture = Error.captureStackTrace, str = String;
  /** Throw e (a wrong receiver's TypeError) with the stack of the call into f, as a native accessor's. */
  const rethrow = (e, f) => { try { capture(e, f); } catch { /* not an object */ } throw e; };
  // Function.prototype.toString answers for each function replaced here with the native
  // function's own text. It is a plain method, not a Proxy: a Proxy is what a prototype-cycle test
  // finds (setPrototypeOf through it does not see the cycle, so the lookup recurses until a
  // RangeError where a native function throws a TypeError at once). Being a method it has no
  // prototype and only length and name, as native functions do; a call on a wrong receiver is
  // the native one's, so it throws the native TypeError.
  //
  // Every frame is its own realm with its own copy of this script and its own registry, and a
  // page can read a function of one realm with another realm's toString (a frame's toString on
  // the page's getter). So a function whose text is not native, and which is not ours, is handed
  // to its own realm's toString when that one is ours too, recognised by its text: reading a
  // function's text, its prototype and a data property run no page code, and a Proxy (whose text
  // reads as native) never gets that far. Not covered: a function of the page's whose prototype the
  // page made a Proxy, whose getOwnPropertyDescriptor trap then runs.
  const native = new WeakMap();
  const fnToString = Function.prototype.toString;
  const toString = { toString() {
    try {
      const t = apply(wget, native, [this]);
      if (t !== undefined) return t;
      const text = apply(fnToString, this, []);
      if (apply(endsWith, text, ['[native code] }'])) return text;
      const p = getPrototypeOf(this);
      const d = p && gopd(p, 'toString');
      const theirs = d && d.value;
      if (typeof theirs === 'function' && theirs !== toString && apply(fnToString, theirs, []) === OWN_TEXT) return apply(theirs, this, []);
      return text;
    } catch (e) { rethrow(e, toString); }
  } }.toString;
  const OWN_TEXT = apply(fnToString, toString, []);
  native.set(toString, apply(fnToString, fnToString, []));
  defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true, enumerable: false });

  /** Replace a getter on proto, keeping its name, length and toString. */
  const getter = (proto, prop, make) => {
    const d = proto && gopd(proto, prop);
    if (!d || !d.get) return;
    const orig = d.get;
    const get = make(orig);
    // A method, not a function literal: no prototype, like a native accessor.
    const fn = { get [prop]() { try { return apply(get, this, []); } catch (e) { rethrow(e, nf); } } };
    const nf = gopd(fn, prop).get;
    native.set(nf, apply(fnToString, orig, []));
    defineProperty(proto, prop, { ...d, get: nf });
  };
  /** Replace a method on proto, keeping its name, length and toString. */
  const method = (proto, prop, make) => {
    const d = proto && gopd(proto, prop);
    if (!d || typeof d.value !== 'function') return;
    const orig = d.value;
    const impl = make(orig);
    const fn = { [prop](...a) { return apply(impl, this, a); } }[prop];
    defineProperty(fn, 'length', { value: orig.length });
    native.set(fn, apply(fnToString, orig, []));
    defineProperty(proto, prop, { ...d, value: fn });
  };

  /** navigator.connection on this site: the fingerprint's figures for it (fingerprint.ts
   *  siteFigures), picked on each read by the host as Chromium does (an about:blank frame takes
   *  its parent's after document.open), and the effective type. A read calls nothing a page can
   *  replace: Reflect.apply and charCodeAt are taken now, and a window's location is unforgeable. */
  function connection(NP, { sites, effectiveType }, host, apply = Reflect.apply, code = ''.charCodeAt) {
    const site = (i) => { const s = host(); let h = 0; for (let j = 0; j < s.length; j++) h = h * 31 + apply(code, s, [j]) >>> 0; return sites[s ? h % 21 : 21][i]; };
    const n = { rtt: () => site(0), downlink: () => site(1), effectiveType: () => effectiveType };
    for (const k in n) getter(NP, k, (orig) => function () { apply(orig, this, []); return n[k](); });
  }

  // navigator.deviceMemory: the native getter first, so a wrong receiver throws its own TypeError.
  const nav = inWorker ? g.WorkerNavigator : g.Navigator;
  if (fp.deviceMemory) getter(nav && nav.prototype, 'deviceMemory', (orig) => function () { apply(orig, this, []); return fp.deviceMemory; });
  // navigator.platform the same way. Emulation.setUserAgentOverride's platform reaches only the
  // page's first renderer: after a cross-site navigation (a new renderer) and in every worker,
  // Chromium answers its own build's "Linux x86_64" under a Windows or macOS user agent. Given
  // only for those (scriptFor): a Linux fingerprint's is Chromium's own everywhere.
  if (fp.platform) getter(nav && nav.prototype, 'platform', (orig) => function () { apply(orig, this, []); return fp.platform; });

  // WebGL: only the two unmasked strings (WEBGL_debug_renderer_info). The guest renders with
  // SwiftShader, whose name every detector knows; its limits and pixels are left as they are.
  if (fp.webgl) {
    const UNMASKED_VENDOR = 0x9245, UNMASKED_RENDERER = 0x9246;
    for (const C of [g.WebGLRenderingContext, g.WebGL2RenderingContext]) {
      method(C && C.prototype, 'getParameter', (orig) => function (p) {
        const v = apply(orig, this, [p]);
        if (p === UNMASKED_VENDOR && typeof v === 'string') return fp.webgl.vendor;
        if (p === UNMASKED_RENDERER && typeof v === 'string') return fp.webgl.renderer;
        return v;
      });
    }
  }

  // navigator.connection: headless Chromium has no network quality estimate (rtt 0). A CDP
  // override of it does not outlive a renderer swap, so it is set here, in pages and workers.
  // A worker's host is its URL's, from the CDP proxy (workerHost; none for a blob or data worker,
  // as in Chromium): reading a worker's location before its own script runs hangs it (Chromium 159).
  if (fp.network?.sites && g.NetworkInformation) connection(g.NetworkInformation.prototype, fp.network, inWorker ? () => workerHost || '' : () => g.location.hostname);

  if (!inWorker) webShare();
  // navigator.share and canShare: Chrome has them on Windows and macOS, never on Linux, the
  // build the guest runs, so a Windows or macOS user agent without them is a tell (creepjs
  // counts it "like headless"). Under such a user agent they are here, in secure windows only
  // (Chrome's [SecureContext]), each failing as Chrome's does before its share sheet: a wrong
  // receiver, the frame's permissions policy, a share in progress, no known field or a bad URL,
  // no user gesture. With a gesture the sheet opens and its user dismisses it (AbortError).
  function webShare() {
    const N = g.Navigator && g.Navigator.prototype, nav = g.navigator;
    const ua = N && gopd(N, 'userAgent');
    if (!ua || 'share' in N || !g.isSecureContext || !/Windows NT|Macintosh/.test(apply(ua.get, nav, []))) return;
    // What a call needs, read now: nothing the page swaps later (a URL or setTimeout of its own)
    // sees a call of ours.
    const P = g.Promise, DE = g.DOMException, TE = g.TypeError, U = g.URL, later = g.setTimeout, rnd = Math.random, doc = g.document, loc = g.location;
    const get = (C, k) => { const d = C && gopd(C.prototype, k); return d && d.get; };
    const activation = get(g.Navigator, 'userActivation'), active = get(g.UserActivation, 'isActive');
    const base = get(g.Node, 'baseURI'), top = g.top;
    // The policy's default allowlist ('self'): Linux Chromium's own policy has no web-share to ask.
    const allowed = () => { try { return top === g || top.location.origin === loc.origin; } catch { return false; } };
    const isNav = (o) => { try { apply(ua.get, o, []); return true; } catch { return false; } };
    const fail = (m, op = 'share') => `Failed to execute '${op}' on 'Navigator': ${m}`;
    const NOT_DATA = "The provided value is not of type 'ShareData'.";
    // Chrome's CanShareInternal: '' when shareable, else the TypeError's text. Members are read
    // as WebIDL reads a dictionary, in name order.
    const why = (d) => {
      if (d == null) d = {};
      if (typeof d !== 'object' && typeof d !== 'function') return NOT_DATA;
      const files = d.files, text = d.text, title = d.title, url = d.url;
      if (text === undefined && title === undefined && url === undefined && !(files && files.length)) {
        return 'No known share data fields supplied. If using only new fields (other than title, text and url), you must feature-detect them first.';
      }
      if (url !== undefined) {
        let u = null; try { u = new U(str(url), apply(base, doc, [])); } catch { /* invalid */ }
        if (!u || !/^https?:$/.test(u.protocol) && u.protocol !== loc.protocol) return 'Invalid URL';
      }
      return '';
    };
    let busy = false;
    const fns = {
      share(...a) {
        const data = a[0];
        if (!isNav(this)) return P.reject(new TE(fail('Illegal invocation')));
        if (!allowed()) return P.reject(new DE(fail('Permission denied'), 'NotAllowedError'));
        if (busy) return P.reject(new DE(fail('An earlier share has not yet completed.'), 'InvalidStateError'));
        const w = why(data);
        if (w) return P.reject(new TE(fail(w)));
        if (!apply(active, apply(activation, nav, []), [])) return P.reject(new DE(fail('Must be handling a user gesture to perform a share request.'), 'NotAllowedError'));
        busy = true;
        return new P((_, reject) => later(() => { busy = false; reject(new DE('Share canceled', 'AbortError')); }, 1500 + rnd() * 2500));
      },
      canShare(...a) {
        const data = a[0];
        if (!isNav(this)) throw new TE('Illegal invocation');
        const w = why(data);
        if (w === NOT_DATA) throw new TE(fail(w, 'canShare'));
        return !w;
      },
    };
    for (const k of ['canShare', 'share']) {
      native.set(fns[k], `function ${k}() { [native code] }`);
      defineProperty(N, k, { value: fns[k], writable: true, enumerable: true, configurable: true });
    }
  }

  // Speech voices: the guest has no speech service, so Chromium lists none; a desktop Chrome
  // lists its network voices at least. Voices of our own are SpeechSynthesisVoice objects whose
  // getters answer from here; Chromium's own (should it ever have some) pass through.
  if (!inWorker && fp.voices && fp.voices.length && g.SpeechSynthesisVoice && g.SpeechSynthesis) {
    const ours = new WeakMap();
    const P = g.SpeechSynthesisVoice.prototype;
    const fields = { voiceURI: (v) => v.name, name: (v) => v.name, lang: (v) => v.lang, localService: (v) => !!v.local, default: (v) => hasOwn(v, 'default') && !!v.default };
    for (const k of Object.keys(fields)) getter(P, k, (orig) => function () { const v = apply(wget, ours, [this]); return v ? fields[k](v) : apply(orig, this, []); });
    const list = fp.voices.map((v) => { const o = Object.create(P); ours.set(o, v); return o; });
    // Its copies are plain arrays: with no constructor to look up, slice reads no Symbol.species.
    defineProperty(list, 'constructor', { value: undefined });
    method(g.SpeechSynthesis.prototype, 'getVoices', (orig) => function () {
      const real = apply(orig, this, []);
      return real.length ? real : apply(slice, list, []);
    });
  }
  // Only for a browser created with console_events (cdp-proxy.cjs part 4): its clients' Runtime
  // domain reaches Chromium. Without it no console call is serialized and the console is native.
  if (fp.consoleGuard) {
    // The console guard. A CDP client with the Runtime domain on (every Playwright and Puppeteer
    // page and worker) makes the inspector serialize each console argument, and serializing an
    // Error formats its stack, which calls the page's own Error.prepareStackTrace: a page sets one,
    // logs an Error and sees it run (the CDP check in the main world and in a Worker). Without a
    // client no stack is formatted. (What Chromium does with no client at all, such as calling an
    // Error's name and message getters or a function's own toString, it does for any desktop user
    // too, and is left alone.) So while the page has a prepareStackTrace of its own:
    //   - a top-level Error argument goes to the console as its "Name: message" text, read from
    //     own data properties only, and its stack stays unformatted, as with no client;
    //   - for any other object argument (which may hold an Error, or be one made by
    //     Error.captureStackTrace) the page's formatter is set aside for the call and put back
    //     after, so it does not run. Such an error's stack is then formatted the default way.
    // With no prepareStackTrace set, the default formatter runs no page code: arguments pass as is.
    // The realm's own Error: V8 reads prepareStackTrace off it, not off whatever window.Error is now.
    // Its descriptor is read, never the property, so a getter the page put there does not run.
    const E = g.Error;
    const customFormatter = () => { const d = gopd(E, 'prepareStackTrace'); return !!d && (hasOwn(d, 'get') ? !!d.get : typeof d.value === 'function'); };
    const isError = typeof E.isError === 'function' ? E.isError : (x) => x instanceof E;
    const own = (o, k) => { const d = gopd(o, k); return d && hasOwn(d, 'value') ? str(d.value) : ''; };
    const asText = (e) => {
      let name = 'Error';
      for (let p = e; p; p = getPrototypeOf(p)) { const d = gopd(p, 'name'); if (d) { if (hasOwn(d, 'value')) name = str(d.value); break; } }
      const m = own(e, 'message');
      return m ? `${name}: ${m}` : name;
    };
    //
    // console.table goes out as console.log. With a client on, the inspector previews every row of
    // a table and only the head of a logged object, so a table of a large object takes many times
    // longer than its log, which is how a page times "devtools open" (more than 10x). With no client
    // neither costs anything, so a page sees the same either way; a client sees a log, not a table.
    const con = g.console;
    if (con) {
      const log = con.log;
      for (const k of ['log', 'debug', 'info', 'warn', 'error', 'trace', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed', 'assert', 'timeLog', 'count', 'countReset', 'timeEnd']) {
        method(con, k, (native) => function (...a) {
          const orig = k === 'table' ? log : native;
          if (!customFormatter()) return apply(orig, this, a);
          let nested = false;
          for (let i = 0; i < a.length; i++) {
            const x = a[i];
            if (x === null || (typeof x !== 'object' && typeof x !== 'function')) continue;
            if (isError(x)) a[i] = asText(x); else nested = true;
          }
          const d = nested && gopd(E, 'prepareStackTrace');
          if (!d || !d.configurable) return apply(orig, this, a);
          // Descriptors of no prototype: one inheriting Object.prototype would read a get the page put there.
          defineProperty(E, 'prepareStackTrace', { __proto__: null, value: undefined, writable: true, configurable: true, enumerable: d.enumerable });
          try { return apply(orig, this, a); } finally { defineProperty(E, 'prepareStackTrace', { __proto__: null, ...d }); }
        });
      }
    }
  }
}

/** The init script for one kind of global (what cdp-proxy.cjs injects): the fingerprint's
 *  values only, as JSON. The platform only when it is not the guest's own (Linux). consoleGuard
 *  only for a browser created with console_events (cdp-proxy.cjs part 4). */
const scriptFor = (f, inWorker, consoleGuard) => `(${ptStealth.toString()})(${JSON.stringify({
  deviceMemory: f?.deviceMemory, webgl: f?.webgl, voices: f?.voices, network: f?.network,
  platform: f && f.platform !== 'linux' ? f.navigatorPlatform : undefined, consoleGuard,
})}, ${inWorker});`;
if (typeof module !== 'undefined') module.exports = { ptStealth, scriptFor };

// ── camouflage wave 3, behind browsers.camo_wave3 ───────────────────────────
// The init script above is what every browser gets while the flag is off: byte for byte the one it
// had before (stealth-lies.test.ts pins it). A browser created with the flag on for its org has
// PT_BROWSER_CAMO=3 in its env (service.ts, image.ts CAMO_ENV), and its proxy injects this one
// instead. What it changes, and why (Dev, 2026-12-04: "Browser camouflage on Dev" report):
//   - Function.prototype.toString's error keeps the native frame "at Function.toString
//     (<anonymous>)": without it creepjs counted 204 lies and named the browser puppeteer-extra.
//   - A replaced method's binding TypeErrors and Web Share's errors carry no frame of ours.
//   - It runs once per realm (the proxy reaches a service worker twice).
//   - WebGL answers the drawn GPU's limits, precisions and extensions (webglProfile.ts);
//     performance.memory.jsHeapSizeLimit is the drawn machine's (fingerprint.ts heapLimitFor).
// Camouflage wave 4 (PT_BROWSER_CAMO=4, browsers.camo_wave4) is this script with the fields only it
// reads (scriptFor3: gzipOs), on wave 3's switches and draw.
function ptStealth3(fp, inWorker, workerHost) {
  'use strict';
  const g = globalThis;
  // What this script calls once the page runs, taken now, before any script of the page's: a page
  // that replaces Function.prototype.call, Reflect.apply, a WeakMap or Object method (or reads
  // the stack of an error thrown inside one of ours) is handed none of our functions, nor the
  // native ones they wrap. A property is read only when it is the object's own (hasOwn), so none
  // the page puts on Object.prototype is read either.
  const { apply } = Reflect, { getPrototypeOf, getOwnPropertyDescriptor: gopd, defineProperty, hasOwn } = Object;
  // Once per realm. The CDP proxy can inject this twice into one service worker (it reaches the
  // worker as the browser's target and as the page's), and a second copy would wrap the first: its
  // toString called the first one's, whose error it then could not put right (creepjs counted 7
  // lies in its service worker). The first copy answers this proxy's mark (scriptFor: random per
  // proxy, never in a page's reach), so a second one stops before it changes anything.
  const MARK = typeof fp.mark === 'string' && fp.mark ? fp.mark : null;
  if (MARK) { try { if (apply(Function.prototype.toString, MARK, []) === MARK) return; } catch { /* the native one: the first copy */ } }
  const wget = WeakMap.prototype.get, endsWith = String.prototype.endsWith, slice = Array.prototype.slice;
  const capture = Error.captureStackTrace, str = String, E = g.Error, TE = g.TypeError;
  /** Throw e (a wrong receiver's TypeError) with the stack of the call into f, as a native accessor's. */
  const rethrow = (e, f) => { try { capture(e, f); } catch { /* not an object */ } throw e; };
  /** A TypeError Chromium's own bindings threw (a wrong receiver, a missing or unconvertible
   *  argument): those come from no frame of their own, so the call into f is where it starts. */
  const bindingError = (e) => e !== null && typeof e === 'object' && getPrototypeOf(e) === TE.prototype;

  // ── an error as the native function's own ──────────────────────────────────
  // Every error carries the frames V8 recorded where it was made, which a page reads (its stack,
  // or the call sites Error.prepareStackTrace is handed). A native function such as
  // Function.prototype.toString has a frame of its own ("at Function.toString (<anonymous>)"),
  // first, right above the page's; one of Chromium's accessors has none. So an error from the
  // native toString called inside ours has that frame and ours under it, and is put right: the
  // native's frame, then the page's (as many as Error.stackTraceLimit lets V8 record), formatted
  // the way V8 does it, now. With ours dropped by captureStackTrace alone, the native frame went
  // too: creepjs read that on every function it probed, 204 "lies", and named it puppeteer-extra.
  // What is read here is taken now, before any script of the page's: the error stack accessor
  // every error shares, and how a call site prints.
  const STACK = (() => { const d = gopd(new E(), 'stack'); return d && d.get && d.set ? d : null; })();
  /** Run f with the realm's Error.<k> set to v (V8 reads both off it), then put back exactly what
   *  the page had there: its descriptor, or nothing. A page that froze it keeps it; f does not run. */
  function withError(k, v, f) {
    const d = gopd(E, k);
    if (d && !d.configurable) throw E;
    defineProperty(E, k, { __proto__: null, value: v, writable: true, enumerable: d ? d.enumerable : false, configurable: true });
    try { return f(); } finally { if (d) defineProperty(E, k, { __proto__: null, ...d }); else delete E[k]; }
  }
  const grab = (_, sites) => sites;
  /** The call sites V8 recorded for o, as a formatter is handed them; no page code runs. */
  const sitesOf = (o) => withError('prepareStackTrace', grab, () => apply(STACK.get, o, []));
  const SITE = (() => { try { const o = {}; capture(o); const s = sitesOf(o)[0]; return { text: s.toString, line: s.getLineNumber }; } catch { return null; } })();
  /** Error.prototype.toString as V8 heads a stack with it (ErrorUtils::ToString). */
  const heading = (e) => {
    const n = e.name, m = e.message;
    const name = n === undefined ? 'Error' : str(n), msg = m === undefined ? '' : str(m);
    return !name ? msg : !msg ? name : `${name}: ${msg}`;
  };
  /** e, thrown by a native function that `ours` called, with the stack it has when the page calls
   *  that native function itself. */
  function asNative(e, ours) {
    if (!STACK || !SITE || e === null || typeof e !== 'object') return e;
    const d = gopd(e, 'stack');
    if (!d || d.get !== STACK.get) return e;
    // The limit as V8 reads it: a number, cut to an integer (no Math call: the page may have replaced it).
    const ld = gopd(E, 'stackTraceLimit'), v = ld && ld.value;
    const n = typeof v !== 'number' || !(v > 0) ? 0 : v >= 2147483647 ? 2147483647 : v - (v % 1);
    // One frame or none: what V8 recorded already is the native call's (ours is past the limit).
    if (!(n > 1)) return e;
    try {
      const top = sitesOf(e);
      // The first frame must be the native function's own: no line, as for every builtin.
      if (!top || !top.length || apply(SITE.line, top[0], []) !== null) { capture(e, ours); return e; }
      const below = {};
      const rest = withError('stackTraceLimit', n - 1, () => { capture(below, ours); return sitesOf(below); });
      const sites = [top[0]];
      for (let i = 0; i < rest.length; i++) defineProperty(sites, i + 1, { value: rest[i], writable: true, enumerable: true, configurable: true });
      // The formatter V8 would call (a Get, as V8 makes it), with the error and its call sites.
      const p = E.prepareStackTrace;
      let value;
      if (typeof p === 'function') {
        try { value = apply(p, E, [e, sites]); } catch { capture(e, ours); return e; }
      } else {
        let h; try { h = heading(e); } catch { h = '<error>'; }
        value = h;
        for (let i = 0; i < sites.length; i++) value += `\n    at ${apply(SITE.text, sites[i], [])}`;
      }
      apply(STACK.set, e, [value]);
    } catch {
      // Anything in the way (a formatter the page froze): the stack of the call into ours, as before.
      try { capture(e, ours); } catch { /* */ }
    }
    return e;
  }
  // Function.prototype.toString answers for each function replaced here with the native
  // function's own text. It is a plain method, not a Proxy: a Proxy is what a prototype-cycle test
  // finds (setPrototypeOf through it does not see the cycle, so the lookup recurses until a
  // RangeError where a native function throws a TypeError at once). Being a method it has no
  // prototype and only length and name, as native functions do; a call on a wrong receiver is
  // the native one's, so it throws the native TypeError.
  //
  // Every frame is its own realm with its own copy of this script and its own registry, and a
  // page can read a function of one realm with another realm's toString (a frame's toString on
  // the page's getter). So a function whose text is not native, and which is not ours, is handed
  // to its own realm's toString when that one is ours too, recognised by its text: reading a
  // function's text, its prototype and a data property run no page code, and a Proxy (whose text
  // reads as native) never gets that far. Not covered: a function of the page's whose prototype the
  // page made a Proxy, whose getOwnPropertyDescriptor trap then runs.
  const native = new WeakMap();
  const fnToString = Function.prototype.toString;
  const toString = { toString() {
    if (MARK !== null && this === MARK) return MARK;
    // WeakMap#get takes any key (a non-object one is simply not there), so it never throws.
    const t = apply(wget, native, [this]);
    if (t !== undefined) return t;
    let text;
    // A receiver that is no function: the native's own TypeError, with the native's own stack.
    try { text = apply(fnToString, this, []); } catch (e) { throw asNative(e, toString); }
    if (apply(endsWith, text, ['[native code] }'])) return text;
    try {
      const p = getPrototypeOf(this);
      const d = p && gopd(p, 'toString');
      const theirs = d && d.value;
      if (typeof theirs === 'function' && theirs !== toString && apply(fnToString, theirs, []) === OWN_TEXT) return apply(theirs, this, []);
      return text;
    } catch (e) { rethrow(e, toString); }
  } }.toString;
  const OWN_TEXT = apply(fnToString, toString, []);
  native.set(toString, apply(fnToString, fnToString, []));
  defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true, enumerable: false });

  /** Replace a getter on proto, keeping its name, length and toString. */
  const getter = (proto, prop, make) => {
    const d = proto && gopd(proto, prop);
    if (!d || !d.get) return;
    const orig = d.get;
    const get = make(orig);
    // A method, not a function literal: no prototype, like a native accessor.
    const fn = { get [prop]() { try { return apply(get, this, []); } catch (e) { rethrow(e, nf); } } };
    const nf = gopd(fn, prop).get;
    native.set(nf, apply(fnToString, orig, []));
    defineProperty(proto, prop, { ...d, get: nf });
  };
  /** Replace a method on proto, keeping its name, length and toString. A TypeError of Chromium's
   *  bindings (a wrong receiver, a missing argument) gets the stack of the call into it, as the
   *  native method's has: none of ours. */
  const method = (proto, prop, make) => {
    const d = proto && gopd(proto, prop);
    if (!d || typeof d.value !== 'function') return;
    const orig = d.value;
    const impl = make(orig);
    const fn = { [prop](...a) { try { return apply(impl, this, a); } catch (e) { if (bindingError(e)) rethrow(e, fn); throw e; } } }[prop];
    defineProperty(fn, 'length', { value: orig.length });
    native.set(fn, apply(fnToString, orig, []));
    defineProperty(proto, prop, { ...d, value: fn });
  };

  /** navigator.connection on this site: the fingerprint's figures for it (fingerprint.ts
   *  siteFigures), picked on each read by the host as Chromium does (an about:blank frame takes
   *  its parent's after document.open), and the effective type. A read calls nothing a page can
   *  replace: Reflect.apply and charCodeAt are taken now, and a window's location is unforgeable. */
  function connection(NP, { sites, effectiveType }, host, apply = Reflect.apply, code = ''.charCodeAt) {
    const site = (i) => { const s = host(); let h = 0; for (let j = 0; j < s.length; j++) h = h * 31 + apply(code, s, [j]) >>> 0; return sites[s ? h % 21 : 21][i]; };
    const n = { rtt: () => site(0), downlink: () => site(1), effectiveType: () => effectiveType };
    for (const k in n) getter(NP, k, (orig) => function () { apply(orig, this, []); return n[k](); });
  }

  // navigator.deviceMemory: the native getter first, so a wrong receiver throws its own TypeError.
  const nav = inWorker ? g.WorkerNavigator : g.Navigator;
  if (fp.deviceMemory) getter(nav && nav.prototype, 'deviceMemory', (orig) => function () { apply(orig, this, []); return fp.deviceMemory; });
  // navigator.platform the same way. Emulation.setUserAgentOverride's platform reaches only the
  // page's first renderer: after a cross-site navigation (a new renderer) and in every worker,
  // Chromium answers its own build's "Linux x86_64" under a Windows or macOS user agent. Given
  // only for those (scriptFor): a Linux fingerprint's is Chromium's own everywhere.
  if (fp.platform) getter(nav && nav.prototype, 'platform', (orig) => function () { apply(orig, this, []); return fp.platform; });

  // WebGL: the two unmasked strings (WEBGL_debug_renderer_info), and what Chrome's WebGL reports on
  // that GPU where the guest's renderer (SwiftShader, on the CPU) reports its own: the limits a
  // getParameter answers, every shader precision, the extensions (webglProfile.ts says which, and
  // where each figure is from). Its pixels and its speed are left as they are.
  if (fp.webgl) {
    const W = fp.webgl, params = W.params || {}, hidden = { __proto__: null }, lower = String.prototype.toLowerCase;
    for (const x of W.hide || []) hidden[apply(lower, x, [])] = true;
    const I32 = g.Int32Array, F32 = g.Float32Array, wset = WeakMap.prototype.set;
    const UNMASKED_VENDOR = 0x9245, UNMASKED_RENDERER = 0x9246, STENCIL_BITS = 0x0d57, FRAMEBUFFER_BINDING = 0x8ca6, VIEWPORT_DIMS = 0x0d3a;
    // getShaderPrecisionFormat's answers, by the object it returned: [rangeMin, rangeMax, precision].
    const precision = new WeakMap();
    for (const C of [g.WebGLRenderingContext, g.WebGL2RenderingContext]) {
      const P = C && C.prototype;
      const lost = P && gopd(P, 'isContextLost'), isLost = lost && lost.value;
      method(P, 'getParameter', (orig) => function (...a) {
        // Chromium's own first: a wrong receiver, no argument or a lost context answer as they do.
        const v = apply(orig, this, a);
        const p = a[0];
        if (typeof p !== 'number' || v === null) return v;
        if (p === UNMASKED_VENDOR && typeof v === 'string') return W.vendor;
        if (p === UNMASKED_RENDERER && typeof v === 'string') return W.renderer;
        if (!hasOwn(params, p)) return v;
        // The default framebuffer's stencil only: a page's own framebuffer has what it attached.
        if (p === STENCIL_BITS && apply(orig, this, [FRAMEBUFFER_BINDING]) !== null) return v;
        const x = params[p];
        if (typeof x === 'number') return x;
        // A fresh typed array each call, as Chromium's: Int32Array for the viewport, else Float32Array.
        const out = new (p === VIEWPORT_DIMS ? I32 : F32)(2);
        out[0] = x[0]; out[1] = x[1];
        return out;
      });
      if (W.hide && W.hide.length) {
        // A hidden extension is neither listed nor turned on (turning one on would add its formats
        // to COMPRESSED_TEXTURE_FORMATS). Names compare as getExtension compares them, ignoring case.
        method(P, 'getSupportedExtensions', (orig) => function (...a) {
          const list = apply(orig, this, a);
          if (!list) return list;
          let j = 0;
          for (let i = 0; i < list.length; i++) if (!hidden[apply(lower, list[i], [])]) list[j++] = list[i];
          list.length = j;
          return list;
        });
        method(P, 'getExtension', (orig) => function (...a) {
          if (a.length && typeof a[0] === 'string' && hidden[apply(lower, a[0], [])]) { apply(isLost, this, []); return null; }
          return apply(orig, this, a);
        });
      }
      if (W.ieee) {
        method(P, 'getShaderPrecisionFormat', (orig) => function (...a) {
          const f = apply(orig, this, a);
          // Float types are 0x8DF0 to 0x8DF2, int types 0x8DF3 to 0x8DF5; anything else gave null.
          if (f && typeof a[1] === 'number') apply(wset, precision, [f, a[1] >= 0x8df3 ? [31, 30, 0] : [127, 127, 23]]);
          return f;
        });
      }
    }
    const SPF = W.ieee && g.WebGLShaderPrecisionFormat && g.WebGLShaderPrecisionFormat.prototype;
    const fields = ['rangeMin', 'rangeMax', 'precision'];
    for (let i = 0; i < 3; i++) {
      getter(SPF, fields[i], (orig) => function () { const v = apply(orig, this, []); const o = apply(wget, precision, [this]); return o ? o[i] : v; });
    }
  }

  // performance.memory and console.memory (one MemoryInfo prototype, a page's only): the heap limit
  // of the machine the fingerprint is (fingerprint.ts heapLimitFor), not the guest's 2 GiB one. A
  // process not locked to a site (a top-level about:blank or data: page) is given its figures in
  // Blink's buckets (memory_info.cc QuantizeMemorySize), so this is too when Chromium's own is.
  if (!inWorker && fp.jsHeapSizeLimit && g.performance) {
    let MI = null;
    try { const m = g.performance.memory; MI = m && getPrototypeOf(m); } catch { /* none */ }
    const quantize = buckets();
    getter(MI, 'jsHeapSizeLimit', (orig) => function () {
      const v = apply(orig, this, []);
      return quantize(v) === v ? quantize(fp.jsHeapSizeLimit) : fp.jsHeapSizeLimit;
    });
  }
  /** Blink's QuantizeMemorySize: 100 buckets from 10 MB to 4 GB, 3 significant digits, in float. */
  function buckets() {
    const fr = Math.fround, list = [];
    let size = fr(10000000), pow10 = 100000000, step = 100000;
    const scale = fr(Math.exp(Math.log(fr(4000000000) / size) / 100));
    for (let i = 0; i < 100; i++) {
      const cur = Math.floor(size);
      list[i] = cur - (cur % step);
      size = fr(size * scale);
      if (size >= pow10) { pow10 *= 10; step *= 10; }
    }
    return (x) => { for (let i = 0; i < 100; i++) if (x <= list[i]) return list[i]; return list[99]; };
  }

  // navigator.connection: headless Chromium has no network quality estimate (rtt 0). A CDP
  // override of it does not outlive a renderer swap, so it is set here, in pages and workers.
  // A worker's host is its URL's, from the CDP proxy (workerHost; none for a blob or data worker,
  // as in Chromium): reading a worker's location before its own script runs hangs it (Chromium 159).
  if (fp.network?.sites && g.NetworkInformation) connection(g.NetworkInformation.prototype, fp.network, inWorker ? () => workerHost || '' : () => g.location.hostname);

  if (!inWorker) webShare();
  // navigator.share and canShare: Chrome has them on Windows and macOS, never on Linux, the
  // build the guest runs, so a Windows or macOS user agent without them is a tell (creepjs
  // counts it "like headless"). Under such a user agent they are here, in secure windows only
  // (Chrome's [SecureContext]), each failing as Chrome's does before its share sheet: a wrong
  // receiver, the frame's permissions policy, a share in progress, no known field or a bad URL,
  // no user gesture. With a gesture the sheet opens and its user dismisses it (AbortError).
  function webShare() {
    const N = g.Navigator && g.Navigator.prototype, nav = g.navigator;
    const ua = N && gopd(N, 'userAgent');
    if (!ua || 'share' in N || !g.isSecureContext || !/Windows NT|Macintosh/.test(apply(ua.get, nav, []))) return;
    // What a call needs, read now: nothing the page swaps later (a URL or setTimeout of its own)
    // sees a call of ours.
    const P = g.Promise, DE = g.DOMException, TE = g.TypeError, U = g.URL, later = g.setTimeout, rnd = Math.random, doc = g.document, loc = g.location;
    const get = (C, k) => { const d = C && gopd(C.prototype, k); return d && d.get; };
    const activation = get(g.Navigator, 'userActivation'), active = get(g.UserActivation, 'isActive');
    const base = get(g.Node, 'baseURI'), top = g.top;
    // The policy's default allowlist ('self'): Linux Chromium's own policy has no web-share to ask.
    const allowed = () => { try { return top === g || top.location.origin === loc.origin; } catch { return false; } };
    const isNav = (o) => { try { apply(ua.get, o, []); return true; } catch { return false; } };
    const fail = (m, op = 'share') => `Failed to execute '${op}' on 'Navigator': ${m}`;
    const NOT_DATA = "The provided value is not of type 'ShareData'.";
    // Chrome's CanShareInternal: '' when shareable, else the TypeError's text. Members are read
    // as WebIDL reads a dictionary, in name order.
    const why = (d) => {
      if (d == null) d = {};
      if (typeof d !== 'object' && typeof d !== 'function') return NOT_DATA;
      const files = d.files, text = d.text, title = d.title, url = d.url;
      if (text === undefined && title === undefined && url === undefined && !(files && files.length)) {
        return 'No known share data fields supplied. If using only new fields (other than title, text and url), you must feature-detect them first.';
      }
      if (url !== undefined) {
        let u = null; try { u = new U(str(url), apply(base, doc, [])); } catch { /* invalid */ }
        if (!u || !/^https?:$/.test(u.protocol) && u.protocol !== loc.protocol) return 'Invalid URL';
      }
      return '';
    };
    let busy = false;
    // Errors with the stack of the call into the function (Blink's have no frame of their own), or
    // none at all for the one a dismissed share sheet gives later.
    const at = (err, f) => { try { capture(err, f); } catch { /* */ } return err; };
    const fns = {
      share(...a) {
        const data = a[0];
        const no = (err) => P.reject(at(err, fns.share));
        if (!isNav(this)) return no(new TE(fail('Illegal invocation')));
        if (!allowed()) return no(new DE(fail('Permission denied'), 'NotAllowedError'));
        if (busy) return no(new DE(fail('An earlier share has not yet completed.'), 'InvalidStateError'));
        const w = why(data);
        if (w) return no(new TE(fail(w)));
        if (!apply(active, apply(activation, nav, []), [])) return no(new DE(fail('Must be handling a user gesture to perform a share request.'), 'NotAllowedError'));
        busy = true;
        return new P((_, reject) => later(function dismissed() { busy = false; reject(at(new DE('Share canceled', 'AbortError'), dismissed)); }, 1500 + rnd() * 2500));
      },
      canShare(...a) {
        const data = a[0];
        if (!isNav(this)) throw at(new TE('Illegal invocation'), fns.canShare);
        const w = why(data);
        if (w === NOT_DATA) throw at(new TE(fail(w, 'canShare')), fns.canShare);
        return !w;
      },
    };
    for (const k of ['canShare', 'share']) {
      native.set(fns[k], `function ${k}() { [native code] }`);
      defineProperty(N, k, { value: fns[k], writable: true, enumerable: true, configurable: true });
    }
  }

  // Speech voices: the guest has no speech service, so Chromium lists none; a desktop Chrome
  // lists its network voices at least. Voices of our own are SpeechSynthesisVoice objects whose
  // getters answer from here; Chromium's own (should it ever have some) pass through.
  if (!inWorker && fp.voices && fp.voices.length && g.SpeechSynthesisVoice && g.SpeechSynthesis) {
    const ours = new WeakMap();
    const P = g.SpeechSynthesisVoice.prototype;
    const fields = { voiceURI: (v) => v.name, name: (v) => v.name, lang: (v) => v.lang, localService: (v) => !!v.local, default: (v) => hasOwn(v, 'default') && !!v.default };
    for (const k of Object.keys(fields)) getter(P, k, (orig) => function () { const v = apply(wget, ours, [this]); return v ? fields[k](v) : apply(orig, this, []); });
    const list = fp.voices.map((v) => { const o = Object.create(P); ours.set(o, v); return o; });
    // Its copies are plain arrays: with no constructor to look up, slice reads no Symbol.species.
    defineProperty(list, 'constructor', { value: undefined });
    method(g.SpeechSynthesis.prototype, 'getVoices', (orig) => function () {
      const real = apply(orig, this, []);
      return real.length ? real : apply(slice, list, []);
    });
  }
  // Camouflage wave 4, a Windows or macOS fingerprint only (scriptFor: fp.gzipOs). A gzip stream's
  // header carries the OS of the zlib that wrote it (RFC 1952, the byte at offset 9), and Chrome's
  // CompressionStream("gzip") writes its build's: 10 on Windows (zlib's WIN32 OS_CODE), 19 on macOS
  // (__APPLE__), 3 on Linux (Unix), the guest's. fingerprint-scan.com reads it (a 1-byte "x" stream,
  // its gzipByte) and scored a Windows fingerprint's Hardware/OS 15 points lower with 10 there
  // (local guest, Chrome for Testing 155, 2026-12-05). So the stream a page reads from a gzip
  // CompressionStream has that byte; the compressed data and every other byte are Chromium's. The
  // readable is Chromium's own piped through one TransformStream, made at the first read and the
  // same object at every read. A stream is gzip when its first bytes are gzip's magic (1f 8b 08):
  // zlib's "deflate" starts 78, and a raw deflate stream never starts 1f (a block type 3).
  if (fp.gzipOs && g.CompressionStream && g.TransformStream && g.ReadableStream && g.TransformStreamDefaultController) {
    const TS = g.TransformStream, pipe = g.ReadableStream.prototype.pipeThrough, os = fp.gzipOs;
    const enqueue = g.TransformStreamDefaultController.prototype.enqueue;
    const piped = new WeakMap(), wsetP = WeakMap.prototype.set;
    if (typeof enqueue === 'function' && typeof pipe === 'function') {
      getter(g.CompressionStream.prototype, 'readable', (orig) => function () {
        const r = apply(orig, this, []);
        const had = apply(wget, piped, [this]);
        if (had) return had;
        let at = 0, gzip = null;
        const head = [];
        const t = new TS({ transform(chunk, c) {
          // Not bytes (Chromium only ever gives a Uint8Array) or not gzip: as it came.
          if (gzip !== false && chunk !== null && typeof chunk === 'object' && typeof chunk.length === 'number') {
            for (let i = 0; i < chunk.length && at + i < 3; i++) head[at + i] = chunk[i];
            if (gzip === null && head.length >= 3) gzip = head[0] === 0x1f && head[1] === 0x8b && head[2] === 0x08;
            if (gzip && at <= 9 && 9 < at + chunk.length) chunk[9 - at] = os;
            at += chunk.length;
          }
          apply(enqueue, c, [chunk]);
        } });
        const out = apply(pipe, r, [t]);
        apply(wsetP, piped, [this, out]);
        return out;
      });
    }
  }

  // Only for a browser created with console_events (cdp-proxy.cjs part 4): its clients' Runtime
  // domain reaches Chromium. Without it no console call is serialized and the console is native.
  if (fp.consoleGuard) {
    // The console guard. A CDP client with the Runtime domain on (every Playwright and Puppeteer
    // page and worker) makes the inspector serialize each console argument, and serializing an
    // Error formats its stack, which calls the page's own Error.prepareStackTrace: a page sets one,
    // logs an Error and sees it run (the CDP check in the main world and in a Worker). Without a
    // client no stack is formatted. (What Chromium does with no client at all, such as calling an
    // Error's name and message getters or a function's own toString, it does for any desktop user
    // too, and is left alone.) So while the page has a prepareStackTrace of its own:
    //   - a top-level Error argument goes to the console as its "Name: message" text, read from
    //     own data properties only, and its stack stays unformatted, as with no client;
    //   - for any other object argument (which may hold an Error, or be one made by
    //     Error.captureStackTrace) the page's formatter is set aside for the call and put back
    //     after, so it does not run. Such an error's stack is then formatted the default way.
    // With no prepareStackTrace set, the default formatter runs no page code: arguments pass as is.
    // The realm's own Error: V8 reads prepareStackTrace off it, not off whatever window.Error is now.
    // Its descriptor is read, never the property, so a getter the page put there does not run.
    const E = g.Error;
    const customFormatter = () => { const d = gopd(E, 'prepareStackTrace'); return !!d && (hasOwn(d, 'get') ? !!d.get : typeof d.value === 'function'); };
    const isError = typeof E.isError === 'function' ? E.isError : (x) => x instanceof E;
    const own = (o, k) => { const d = gopd(o, k); return d && hasOwn(d, 'value') ? str(d.value) : ''; };
    const asText = (e) => {
      let name = 'Error';
      for (let p = e; p; p = getPrototypeOf(p)) { const d = gopd(p, 'name'); if (d) { if (hasOwn(d, 'value')) name = str(d.value); break; } }
      const m = own(e, 'message');
      return m ? `${name}: ${m}` : name;
    };
    //
    // console.table goes out as console.log. With a client on, the inspector previews every row of
    // a table and only the head of a logged object, so a table of a large object takes many times
    // longer than its log, which is how a page times "devtools open" (more than 10x). With no client
    // neither costs anything, so a page sees the same either way; a client sees a log, not a table.
    const con = g.console;
    if (con) {
      const log = con.log;
      for (const k of ['log', 'debug', 'info', 'warn', 'error', 'trace', 'dir', 'dirxml', 'table', 'group', 'groupCollapsed', 'assert', 'timeLog', 'count', 'countReset', 'timeEnd']) {
        method(con, k, (native) => function (...a) {
          const orig = k === 'table' ? log : native;
          if (!customFormatter()) return apply(orig, this, a);
          let nested = false;
          for (let i = 0; i < a.length; i++) {
            const x = a[i];
            if (x === null || (typeof x !== 'object' && typeof x !== 'function')) continue;
            if (isError(x)) a[i] = asText(x); else nested = true;
          }
          const d = nested && gopd(E, 'prepareStackTrace');
          if (!d || !d.configurable) return apply(orig, this, a);
          // Descriptors of no prototype: one inheriting Object.prototype would read a get the page put there.
          defineProperty(E, 'prepareStackTrace', { __proto__: null, value: undefined, writable: true, configurable: true, enumerable: d.enumerable });
          try { return apply(orig, this, a); } finally { defineProperty(E, 'prepareStackTrace', { __proto__: null, ...d }); }
        });
      }
    }
  }
}

/** This proxy's mark (ptStealth3's once-per-realm check): random, so no page can know it. */
const MARK = require('crypto').randomBytes(16).toString('hex');
/** zlib's OS byte in a gzip header written by Chrome on each platform (wave 4, gzipOs above). */
const GZIP_OS = { windows: 10, mac: 19 };
/** The wave-3 script, with what it reads of the fingerprint; wave 4 adds what only it reads (at
 *  wave 3 those fields are undefined, which JSON leaves out: wave 3's script, byte for byte). */
const scriptFor3 = (f, inWorker, consoleGuard, wave = 3) => `(${ptStealth3.toString()})(${JSON.stringify({
  deviceMemory: f?.deviceMemory, jsHeapSizeLimit: f?.jsHeapSizeLimit, webgl: f?.webgl, voices: f?.voices, network: f?.network,
  platform: f && f.platform !== 'linux' ? f.navigatorPlatform : undefined, consoleGuard, mark: MARK,
  gzipOs: wave >= 4 && f ? GZIP_OS[f.platform] : undefined,
})}, ${inWorker});`;
/** The camouflage wave of a browser whose create asked for one: its proxy's env (image.ts
 *  CAMO_ENV), 3 or 4; any other value is none (the script every browser had before). */
const camoWave = () => { const v = typeof process !== 'undefined' ? process.env.PT_BROWSER_CAMO : undefined; return v === '3' ? 3 : v === '4' ? 4 : 0; };
if (typeof module !== 'undefined') {
  const scriptFor1 = module.exports.scriptFor;
  module.exports = { ptStealth, ptStealth3, scriptFor: (f, inWorker, consoleGuard) => { const w = camoWave(); return w ? scriptFor3(f, inWorker, consoleGuard, w) : scriptFor1(f, inWorker, consoleGuard); } };
}
