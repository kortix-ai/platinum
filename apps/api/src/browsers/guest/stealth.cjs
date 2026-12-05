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
