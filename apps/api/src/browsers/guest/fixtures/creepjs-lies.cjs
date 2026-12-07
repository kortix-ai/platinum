// CreepJS's lie detector for one function, ported as is from its source (src/lies/index.ts,
// queryLies and its helpers, at abrahamjuliot/creepjs 10aa6724cd33a1015db1574211890518cd04f0cc;
// TypeScript annotations dropped, Blink assumed). CreepJS counted 204 lies on every Platinum browser
// (and named it "puppeteer-extra") when Function.prototype.toString's error lost its native frame;
// the stealth tests run these exact checks against the init script (stealth.cjs) in V8 and in
// Chromium.
//
// MIT License. Copyright (c) 2021 abrahamjuliot. Permission is hereby granted, free of charge, to
// any person obtaining a copy of this software and associated documentation files (the
// "Software"), to deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
// Software, and to permit persons to whom the Software is furnished to do so, subject to the
// following conditions: The above copyright notice and this permission notice shall be included in
// all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT
// WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN
// ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR
// THE USE OR OTHER DEALINGS IN THE SOFTWARE.

/**
 * Runs in the realm under test, as its source: `(${creepjsLies})(targets)` with targets a list of
 * [interface expression, { target?: names[] }]. Returns { 'Iface.name': [lie types] } for every
 * function or getter that lied, as CreepJS's searchLies records them, plus the stack lines CreepJS
 * reads for Function.prototype.toString.
 */
function creepjsLies(targets) {
  const IS_BLINK = true, IS_GECKO = false, IS_WEBKIT = false, HAS_REFLECT = 'Reflect' in self;
  const RAND = 'xrandom1';
  const isTypeError = (err) => err.constructor.name == 'TypeError';
  function failsTypeError({ spawnErr, withStack, final }) {
    try { spawnErr(); throw Error(); } catch (err) {
      if (!isTypeError(err)) return true;
      return withStack ? withStack(err) : false;
    } finally { final && final(); }
  }
  function failsWithError(fn) { try { fn(); return false; } catch (err) { return true; } }
  function hasKnownToString(name) {
    return {
      [`function ${name}() { [native code] }`]: true,
      [`function get ${name}() { [native code] }`]: true,
      ['function () { [native code] }']: true,
      [`function ${name}() {${'\n'}    [native code]${'\n'}}`]: true,
      [`function get ${name}() {${'\n'}    [native code]${'\n'}}`]: true,
      [`function () {${'\n'}    [native code]${'\n'}}`]: true,
    };
  }
  function hasValidStack(err, reg, i = 1) { if (i === 0) return reg.test(err.message); return reg.test(err.stack.split('\n')[i]); }
  const AT_FUNCTION = /at Function\.toString /;
  const AT_OBJECT = /at Object\.toString/;
  const FUNCTION_INSTANCE = /at (Function\.)?\[Symbol.hasInstance\]/;
  const PROXY_INSTANCE = /at (Proxy\.)?\[Symbol.hasInstance\]/;
  const STRICT_MODE = /strict mode/;

  function queryLies({ scope, apiFunction, proto, obj, lieProps }) {
    if (typeof apiFunction != 'function') return { lied: 0, lieTypes: [] };
    const name = apiFunction.name.replace(/get\s/, '');
    const objName = obj?.name;
    const nativeProto = Object.getPrototypeOf(apiFunction);
    let lies = {
      ['failed illegal error']: !!obj && failsTypeError({ spawnErr: () => obj.prototype[name] }),
      ['failed undefined properties']: (!!obj && /^(screen|navigator)$/i.test(objName) && !!(
        Object.getOwnPropertyDescriptor(self[objName.toLowerCase()], name) || (HAS_REFLECT && Reflect.getOwnPropertyDescriptor(self[objName.toLowerCase()], name)))),
      ['failed call interface error']: failsTypeError({ spawnErr: () => { new apiFunction(); apiFunction.call(proto); } }),
      ['failed apply interface error']: failsTypeError({ spawnErr: () => { new apiFunction(); apiFunction.apply(proto); } }),
      ['failed new instance error']: failsTypeError({ spawnErr: () => new apiFunction() }),
      ['failed class extends error']: !IS_WEBKIT && failsTypeError({ spawnErr: () => { class Fake extends apiFunction { } } }),
      ['failed null conversion error']: failsTypeError({
        spawnErr: () => Object.setPrototypeOf(apiFunction, null).toString(),
        final: () => Object.setPrototypeOf(apiFunction, nativeProto),
      }),
      ['failed toString']: (
        !hasKnownToString(name)[scope.Function.prototype.toString.call(apiFunction)] ||
        !hasKnownToString('toString')[scope.Function.prototype.toString.call(apiFunction.toString)]),
      ['failed "prototype" in function']: 'prototype' in apiFunction,
      ['failed descriptor']: !!(
        Object.getOwnPropertyDescriptor(apiFunction, 'arguments') || Reflect.getOwnPropertyDescriptor(apiFunction, 'arguments') ||
        Object.getOwnPropertyDescriptor(apiFunction, 'caller') || Reflect.getOwnPropertyDescriptor(apiFunction, 'caller') ||
        Object.getOwnPropertyDescriptor(apiFunction, 'prototype') || Reflect.getOwnPropertyDescriptor(apiFunction, 'prototype') ||
        Object.getOwnPropertyDescriptor(apiFunction, 'toString') || Reflect.getOwnPropertyDescriptor(apiFunction, 'toString')),
      ['failed own property']: !!(apiFunction.hasOwnProperty('arguments') || apiFunction.hasOwnProperty('caller') ||
        apiFunction.hasOwnProperty('prototype') || apiFunction.hasOwnProperty('toString')),
      ['failed descriptor keys']: Object.keys(Object.getOwnPropertyDescriptors(apiFunction)).sort().toString() != 'length,name',
      ['failed own property names']: Object.getOwnPropertyNames(apiFunction).sort().toString() != 'length,name',
      ['failed own keys names']: HAS_REFLECT && Reflect.ownKeys(apiFunction).sort().toString() != 'length,name',
      ['failed object toString error']: (
        failsTypeError({ spawnErr: () => Object.create(apiFunction).toString(), withStack: (err) => IS_BLINK && !hasValidStack(err, AT_FUNCTION) }) ||
        failsTypeError({ spawnErr: () => Object.create(new Proxy(apiFunction, {})).toString(), withStack: (err) => IS_BLINK && !hasValidStack(err, AT_OBJECT) })),
      ['failed at incompatible proxy error']: failsTypeError({
        spawnErr: () => { apiFunction.arguments; apiFunction.caller; },
        withStack: (err) => IS_GECKO && !hasValidStack(err, STRICT_MODE, 0),
      }),
      ['failed at toString incompatible proxy error']: failsTypeError({
        spawnErr: () => { apiFunction.toString.arguments; apiFunction.toString.caller; },
        withStack: (err) => IS_GECKO && !hasValidStack(err, STRICT_MODE, 0),
      }),
      ['failed at too much recursion error']: failsTypeError({
        spawnErr: () => { Object.setPrototypeOf(apiFunction, Object.create(apiFunction)).toString(); },
        final: () => Object.setPrototypeOf(apiFunction, nativeProto),
      }),
    };
    const detectProxies = (name == 'toString' || !!lieProps['Function.toString'] || !!lieProps['Permissions.query']);
    if (detectProxies) {
      // let, not const: `proxy2++` below never runs (the cycle throws first), but a parser that
      // rejects assigning a const at compile time (bun's) would refuse the whole file.
      let proxy1 = new Proxy(apiFunction, {}), proxy2 = new Proxy(apiFunction, {}), proxy3 = new Proxy(apiFunction, {});
      lies = {
        ...lies,
        ['failed at too much recursion __proto__ error']: !failsTypeError({
          spawnErr: () => { apiFunction.__proto__ = proxy; apiFunction++; },
          final: () => Object.setPrototypeOf(apiFunction, nativeProto),
        }),
        ['failed at chain cycle error']: !failsTypeError({
          spawnErr: () => { Object.setPrototypeOf(proxy1, Object.create(proxy1)).toString(); },
          final: () => Object.setPrototypeOf(proxy1, nativeProto),
        }),
        ['failed at chain cycle __proto__ error']: !failsTypeError({
          spawnErr: () => { proxy2.__proto__ = proxy2; proxy2++; },
          final: () => Object.setPrototypeOf(proxy2, nativeProto),
        }),
        ['failed at reflect set proto']: HAS_REFLECT && failsTypeError({
          spawnErr: () => { Reflect.setPrototypeOf(apiFunction, Object.create(apiFunction)); RAND in apiFunction; throw new TypeError(); },
          final: () => Object.setPrototypeOf(apiFunction, nativeProto),
        }),
        ['failed at reflect set proto proxy']: HAS_REFLECT && !failsTypeError({
          spawnErr: () => { Reflect.setPrototypeOf(proxy3, Object.create(proxy3)); RAND in proxy3; },
          final: () => Object.setPrototypeOf(proxy3, nativeProto),
        }),
        ['failed at instanceof check error']: IS_BLINK && (
          failsTypeError({ spawnErr: () => { apiFunction instanceof apiFunction; }, withStack: (err) => !hasValidStack(err, FUNCTION_INSTANCE) }) ||
          failsTypeError({ spawnErr: () => { const proxy = new Proxy(apiFunction, {}); proxy instanceof proxy; }, withStack: (err) => !hasValidStack(err, PROXY_INSTANCE) })),
        ['failed at define properties']: IS_BLINK && HAS_REFLECT && failsWithError(() => {
          Object.defineProperty(apiFunction, '', { configurable: true }).toString();
          Reflect.deleteProperty(apiFunction, '');
        }),
      };
    }
    const lieTypes = Object.keys(lies).filter((key) => !!lies[key]);
    return { lied: lieTypes.length, lieTypes };
  }

  // searchLies, as CreepJS walks an interface: every own property of its prototype (or of the
  // object itself), functions first, else the getter.
  const props = {};
  for (const [expr, config] of targets) {
    let obj; try { obj = (0, eval)(expr); if (!obj) continue; } catch { continue; }
    const { target } = config || {};
    const interfaceObject = obj.prototype ? obj.prototype : obj;
    for (const name of [...new Set([...Object.getOwnPropertyNames(interfaceObject), ...Object.keys(interfaceObject)])].sort()) {
      if (name == 'constructor' || (target && !target.includes(name))) continue;
      const objectNameString = /\s(.+)\]/;
      const apiName = `${obj.name ? obj.name : objectNameString.test(obj) ? objectNameString.exec(obj)?.[1] : expr}.${name}`;
      try {
        const proto = obj.prototype ? obj.prototype : obj;
        let res;
        try {
          const apiFunction = proto[name];
          if (typeof apiFunction == 'function') {
            res = queryLies({ scope: self, apiFunction: proto[name], proto, obj: null, lieProps: props });
            if (res.lied) props[apiName] = res.lieTypes;
            continue;
          }
          if (name != 'name' && name != 'length' && name[0] !== name[0].toUpperCase()) { props[apiName] = ['failed descriptor.value undefined']; continue; }
        } catch (error) { /* a getter: below */ }
        const getterFunction = Object.getOwnPropertyDescriptor(proto, name).get;
        res = queryLies({ scope: self, apiFunction: getterFunction, proto, obj, lieProps: props });
        if (res.lied) props[apiName] = res.lieTypes;
      } catch (error) { props[apiName] = ['failed prototype test execution']; }
    }
  }
  const stack = (f) => { try { f(); return null; } catch (e) { return e.stack.split('\n').slice(0, 3).map((l) => l.trim()); } };
  return {
    lies: props,
    stacks: {
      objectCreate: stack(() => Object.create(Math.max).toString()),
      objectCreateProxy: stack(() => Object.create(new Proxy(Math.max, {})).toString()),
    },
  };
}

module.exports = { creepjsLies };
