// What the CDP proxy (cdp-proxy.cjs) runs in every page, frame and worker of the browser before
// any of its own script, for the parts of a fingerprint that no Chromium switch or CDP override
// reaches: navigator.deviceMemory, the unmasked WebGL vendor and renderer, and the speech voices,
// and navigator.platform, which a client's own CDP override can undo.
// Everything else is native (switches, Emulation.*), and is better for it: a property redefined
// here is something a careful page can find; one Chromium itself reports is not.
//
// One function, sent as its source: `(${ptStealth})(fp, inWorker)`. It leaves no global behind.
// Each replaced function is registered so Function.prototype.toString answers for it as for the
// native one it replaced.

/* eslint-disable no-extend-native */
function ptStealth(fp, inWorker) {
  'use strict';
  const g = globalThis;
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
  // reads as native) never gets that far.
  const native = new WeakMap();
  const fnToString = Function.prototype.toString;
  const toString = { toString() {
    if (native.has(this)) return native.get(this);
    const text = Reflect.apply(fnToString, this, []);
    if (text.endsWith('[native code] }')) return text;
    const p = Object.getPrototypeOf(this);
    const d = p && Object.getOwnPropertyDescriptor(p, 'toString');
    const theirs = d && d.value;
    if (typeof theirs === 'function' && theirs !== toString && Reflect.apply(fnToString, theirs, []) === OWN_TEXT) return Reflect.apply(theirs, this, []);
    return text;
  } }.toString;
  const OWN_TEXT = Reflect.apply(fnToString, toString, []);
  native.set(toString, Reflect.apply(fnToString, fnToString, []));
  Object.defineProperty(Function.prototype, 'toString', { value: toString, writable: true, configurable: true, enumerable: false });

  /** Replace a getter on proto, keeping its name, length and toString. */
  const getter = (proto, prop, make) => {
    const d = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || !d.get) return;
    const orig = d.get;
    const get = make(orig);
    // A method, not a function literal: no prototype, like a native accessor.
    const fn = { get [prop]() { return get.call(this); } };
    const nf = Object.getOwnPropertyDescriptor(fn, prop).get;
    native.set(nf, Reflect.apply(fnToString, orig, []));
    Object.defineProperty(proto, prop, { ...d, get: nf });
  };
  /** Replace a method on proto, keeping its name, length and toString. */
  const method = (proto, prop, make) => {
    const d = proto && Object.getOwnPropertyDescriptor(proto, prop);
    if (!d || typeof d.value !== 'function') return;
    const orig = d.value;
    const impl = make(orig);
    const fn = { [prop](...a) { return impl.apply(this, a); } }[prop];
    Object.defineProperty(fn, 'length', { value: orig.length });
    native.set(fn, Reflect.apply(fnToString, orig, []));
    Object.defineProperty(proto, prop, { ...d, value: fn });
  };

  // navigator.deviceMemory: the native getter first, so a wrong receiver throws its own TypeError.
  const nav = inWorker ? g.WorkerNavigator : g.Navigator;
  if (fp.deviceMemory) getter(nav && nav.prototype, 'deviceMemory', (orig) => function () { orig.call(this); return fp.deviceMemory; });

  // navigator.platform, given only for a platform that is not the guest's own. The CDP override
  // sets it for the whole page rather than per session, so a client that sends an override of its
  // own (Playwright sends every page an empty one) puts it back to the guest's "Linux x86_64"
  // while the UA and client hints stay the fingerprint's.
  if (fp.platform) getter(nav && nav.prototype, 'platform', (orig) => function () { orig.call(this); return fp.platform; });

  // WebGL: only the two unmasked strings (WEBGL_debug_renderer_info). The guest renders with
  // SwiftShader, whose name every detector knows; its limits and pixels are left as they are.
  if (fp.webgl) {
    const UNMASKED_VENDOR = 0x9245, UNMASKED_RENDERER = 0x9246;
    for (const C of [g.WebGLRenderingContext, g.WebGL2RenderingContext]) {
      method(C && C.prototype, 'getParameter', (orig) => function (p) {
        const v = orig.call(this, p);
        if (p === UNMASKED_VENDOR && typeof v === 'string') return fp.webgl.vendor;
        if (p === UNMASKED_RENDERER && typeof v === 'string') return fp.webgl.renderer;
        return v;
      });
    }
  }

  // navigator.connection: headless Chromium has no network quality estimate (rtt 0). A CDP
  // override of it does not outlive a renderer swap, so it is set here, in pages and workers.
  if (fp.network && g.NetworkInformation) {
    const NP = g.NetworkInformation.prototype;
    getter(NP, 'rtt', (orig) => function () { orig.call(this); return fp.network.rtt; });
    getter(NP, 'downlink', (orig) => function () { orig.call(this); return fp.network.downlink; });
  }

  // Speech voices: the guest has no speech service, so Chromium lists none; a desktop Chrome
  // lists its network voices at least. Voices of our own are SpeechSynthesisVoice objects whose
  // getters answer from here; Chromium's own (should it ever have some) pass through.
  if (!inWorker && fp.voices && fp.voices.length && g.SpeechSynthesisVoice && g.SpeechSynthesis) {
    const ours = new WeakMap();
    const P = g.SpeechSynthesisVoice.prototype;
    const fields = { voiceURI: (v) => v.name, name: (v) => v.name, lang: (v) => v.lang, localService: (v) => !!v.local, default: (v) => !!v.default };
    for (const k of Object.keys(fields)) getter(P, k, (orig) => function () { return ours.has(this) ? fields[k](ours.get(this)) : orig.call(this); });
    const list = fp.voices.map((v) => { const o = Object.create(P); ours.set(o, v); return o; });
    method(g.SpeechSynthesis.prototype, 'getVoices', (orig) => function () {
      const real = orig.call(this);
      return real.length ? real : list.slice();
    });
  }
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
  const customFormatter = () => { const d = Object.getOwnPropertyDescriptor(E, 'prepareStackTrace'); return !!d && (!!d.get || typeof d.value === 'function'); };
  const isError = typeof E.isError === 'function' ? E.isError : (x) => x instanceof E;
  const own = (o, k) => { const d = Object.getOwnPropertyDescriptor(o, k); return d && 'value' in d ? String(d.value) : ''; };
  const asText = (e) => {
    let name = 'Error';
    for (let p = e; p; p = Object.getPrototypeOf(p)) { const d = Object.getOwnPropertyDescriptor(p, 'name'); if (d) { if ('value' in d) name = String(d.value); break; } }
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
        if (!customFormatter()) return orig.apply(this, a);
        let nested = false;
        for (let i = 0; i < a.length; i++) {
          const x = a[i];
          if (x === null || (typeof x !== 'object' && typeof x !== 'function')) continue;
          if (isError(x)) a[i] = asText(x); else nested = true;
        }
        const d = nested && Object.getOwnPropertyDescriptor(E, 'prepareStackTrace');
        if (!d || !d.configurable) return orig.apply(this, a);
        Object.defineProperty(E, 'prepareStackTrace', { value: undefined, writable: true, configurable: true, enumerable: d.enumerable });
        try { return orig.apply(this, a); } finally { Object.defineProperty(E, 'prepareStackTrace', d); }
      });
    }
  }
}
if (typeof module !== 'undefined') module.exports = { ptStealth };
