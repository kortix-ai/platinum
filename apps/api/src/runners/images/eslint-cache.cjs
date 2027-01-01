'use strict';
// ESLint result cache for repositories that opt in (run-job.eslint.sh wires it in).
//
// Loaded into every Node process of the job with NODE_OPTIONS=--require (the
// runner's .env, written by run-job.eslint.sh). In a process that never loads
// ESLint it installs one Module._load hook and nothing else. When ESLint's
// Node API is constructed without a cache of its own, this turns ESLint's
// result cache on (strategy "content": a checkout resets mtimes), in a local
// file first fetched from the host's runner cache and sent back after the lint.
//
// The cache must never change a job's result, above all never turn a failing
// lint green. A file's cached result is used only when every input it
// depends on is known and is part of what the cache checks:
//   - The cache FILE is chosen by a hash of every result-affecting option
//     (ESLint's own cache ignores --quiet's rule filter), the cwd, every
//     lockfile, package.json and tsconfig.json from the cwd up, the config
//     file's bytes, ESLint's version and the Node version.
//   - Each entry also records a hash of the code its rules run: the source
//     of every enabled rule, parser and processor, plus the contents of every
//     module this process loaded from outside node_modules (local plugins,
//     their helpers, workspace packages: whatever no lockfile covers), seen
//     through require.cache and a module.registerHooks load hook. A Node
//     without registerHooks (< 22.15 / 23.5) cannot see ESM imports, so the
//     cache stays off there.
//   - A file is cached only when nothing outside it can change its result
//     (mode "safe", the default): every enabled rule is an ESLint core rule
//     (checked against that ESLint's list, so --rulesdir rules do not pass)
//     or a rule of a known single-file plugin; the parser is one that reads
//     only its input (espree, untyped typescript-eslint, jsonc/yaml/toml, and
//     @babel/eslint-parser only with its config files off); no processor, no
//     type-aware parserOptions, a JavaScript language, and no inline
//     configuration comment in the file. Local rules (the repository's own
//     code) are never cached in this mode. @next/next/no-html-link-for-pages
//     is keyed on the route listing it reads (single pages directory only).
//   - Mode "local" (a repository listed as owner/name=local) also allows
//     local rules, when EVERY module loaded from outside node_modules parses
//     and is free of fs/env/clock/randomness/dynamic code and of state that
//     outlives one file. Anything it cannot check: not cached.
//   - Any error anywhere, a cache that does not answer, a corrupt download:
//     ESLint runs exactly as it would without this file.
//   - CI_ESLINT_CACHE=0 in a step's env turns it off for that step.
//
// Environment:
//   CI_ESLINT_CACHE        safe | local | all ("all" skips every check above,
//                         with ESLint's documented caveat); anything else: off
//   CI_ESLINT_CACHE_URL    http://<bridge gateway>:7470/eslint/v1 (the host's runner cache, which
//                          knows the VM by its address; loopback or a private IPv4 address only)
//   CI_ESLINT_CACHE_DIR    local directory for cache files (default: <tmpdir>/ci-eslint-cache)
//   CI_ESLINT_CACHE_DEBUG  1: one line per decision on stderr
// Plain CommonJS; no dependencies.
(function main() {
  const env = process.env;
  const mode = env.CI_ESLINT_CACHE;
  if (mode !== 'safe' && mode !== 'local' && mode !== 'all') return;
  const base = (env.CI_ESLINT_CACHE_URL || '').replace(/\/+$/, '');
  // Only the host's cache: loopback, or a private IPv4 address (the sandbox bridge gateway).
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2})(:\d+)?\//.test(base + '/')) return;

  // Only what the hook needs, up front; the rest when ESLint shows up.
  const Module = require('module');
  const path = require('path');
  const fs = require('fs');
  let crypto = null;

  const MAX_BYTES = 8 * 1024 * 1024;
  const GET_BUDGET_MS = 4000;      // all downloads of this process together
  const PUT_BUDGET_MS = 4000;      // all uploads of this process together
  const debug = env.CI_ESLINT_CACHE_DEBUG === '1';
  const say = msg => { if (debug) { try { process.stderr.write(`runner eslint cache: ${msg}\n`); } catch (e) { /* closed */ } } };
  const sha = (...parts) => {
    crypto = crypto || require('crypto');
    const h = crypto.createHash('sha256');
    for (const p of parts) h.update(typeof p === 'string' || Buffer.isBuffer(p) ? p : String(p)).update('\0');
    return h.digest('hex');
  };
  let dirMemo = null;
  // Absolute: ESLint resolves its cache location against its cwd, and the
  // patched LintResultCache recognises this file's caches by that path.
  const cacheDir = () => (dirMemo = dirMemo || path.resolve(env.CI_ESLINT_CACHE_DIR || path.join(require('os').tmpdir(), 'ci-eslint-cache')));

  const ESLINT_CLASS = /[\\/]eslint\d*[\\/]lib[\\/]eslint[\\/](flat-)?eslint\.js$/;
  const RESULT_CACHE = /[\\/]eslint\d*[\\/]lib[\\/](.+[\\/])?lint-result-cache\.js$/;
  const pkgRoot = file => file.replace(/[\\/]lib[\\/].*$/, '');
  const inNodeModules = f => /[\\/]node_modules[\\/]/.test(f);

  // ─── modules loaded from outside node_modules ────────────────────────────

  const loaded = new Set();   // file paths seen by the load hook
  let hooks = false;
  function watchModules() {
    if (hooks) return true;
    if (typeof Module.registerHooks !== 'function') return false;
    const { fileURLToPath } = require('url');
    Module.registerHooks({
      load(url, context, next) {
        try { if (url.startsWith('file:') && !url.includes('/node_modules/')) loaded.add(fileURLToPath(url.replace(/[?#].*$/, ''))); } catch (e) { /* not a path */ }
        return next(url, context);
      },
    });
    hooks = true;
    return true;
  }
  const realOf = f => { try { return fs.realpathSync(f); } catch (e) { return null; } };
  let localMemo = { n: -1, files: [], hash: '', sources: new Map() };
  /** Every loaded module whose real path is outside node_modules, with its contents. */
  function localModules() {
    const names = new Set(loaded);
    for (const k of Object.keys(Module._cache || {})) names.add(k);
    if (names.size === localMemo.n) return localMemo;
    const files = [];
    for (const f of names) {
      if (!path.isAbsolute(f) || f === __filename) continue;
      const r = realOf(f);
      if (r && !inNodeModules(r) && !files.includes(r)) files.push(r);
    }
    files.sort();
    const sources = new Map();
    const parts = [];
    for (const f of files) {
      let b;
      try { b = fs.readFileSync(f); } catch (e) { throw new Error(`cannot read ${f}`); }
      sources.set(f, b.toString('utf8'));
      parts.push(f, b);
    }
    localMemo = { n: names.size, files, hash: sha(...parts), sources };
    return localMemo;
  }
  const src = f => (typeof f === 'function' ? Function.prototype.toString.call(f) : '');
  /** The local module that defines this function, or null (it comes from node_modules). */
  function definedIn(fn) {
    const s = src(fn);
    if (s.length < 12) return null;
    for (const [f, text] of localModules().sources) if (text.includes(s)) return f;
    return null;
  }

  // ─── local code (mode "local" only) ──────────────────────────────────────
  //
  // Every module loaded from outside node_modules (not only the one holding a
  // rule's create: a local wrapper may call code elsewhere) is parsed and must
  // be free of anything that makes a result depend on more than the file:
  // filesystem, environment, clock, randomness, dynamic code, or state that
  // outlives one file (a binding declared outside every `create` function
  // that anything writes to or mutates). Unparseable: refused.

  // Bare imports a local module may make: pure AST helpers, and ESLint
  // configs and plugins at their entry points (their rules are classified by
  // name, their code is in the lockfile).
  const PURE_IMPORTS = new Set(['@typescript-eslint/utils', '@typescript-eslint/types', 'eslint-visitor-keys', 'esquery', 'estraverse',
    'esutils', '@eslint-community/eslint-utils', 'eslint-utils', 'path', 'node:path', 'eslint', 'eslint/config', '@eslint/js',
    'typescript-eslint', 'globals', '@eslint/compat', '@eslint/eslintrc']);
  const CONFIG_PKG = /^(?:@[a-z0-9._-]+\/)?eslint-(?:plugin|config)(?:-[a-z0-9._-]+)?(?:\/[a-z0-9._-]+)?$|^@[a-z0-9._-]+\/eslint-(?:plugin|config)(?:\/[a-z0-9._-]+)?$/;
  const DEEP = /\/(?:lib|dist|src|utils?|internal|build)(?:\/|$)/;
  const bareOk = spec => PURE_IMPORTS.has(spec) || (CONFIG_PKG.test(spec) && !DEEP.test(spec));
  const IMPURE_GLOBALS = new Set(['process', 'Date', 'performance', 'globalThis', 'global', 'window', 'self', 'eval', 'Function',
    'Intl', 'crypto', 'navigator', 'Bun', 'Deno', 'require', 'module', 'exports', '__dirname', '__filename', 'WebAssembly', 'fetch']);
  const MUTATORS = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'add', 'delete', 'clear']);

  let parseTools = null;
  function toolsFor(eslintFile) {
    if (parseTools) return parseTools;
    const req = Module.createRequire(eslintFile);
    parseTools = { espree: req('espree'), scope: req('eslint-scope') };
    return parseTools;
  }
  function parseModule(text, file, tools) {
    const opts = { ecmaVersion: 'latest', range: true, loc: false };
    const kinds = /\.cjs$/.test(file) ? ['commonjs'] : /\.mjs$/.test(file) ? ['module'] : ['module', 'commonjs'];
    for (const sourceType of kinds) {
      try { return { ast: tools.espree.parse(text, { ...opts, sourceType }), sourceType }; } catch (e) { /* next */ }
    }
    return null;
  }
  const isFn = n => n && (n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression' || n.type === 'FunctionDeclaration');
  /** Why one local module is not pure, or null. */
  function moduleImpure(file, text, tools) {
    const name = path.basename(file);
    if (/\.json$/.test(file)) return null;   // data: its bytes are in the hash
    const parsed = parseModule(text, file, tools);
    if (!parsed) return `${name} cannot be parsed`;
    const { ast, sourceType } = parsed;
    const parent = new Map();
    const createFns = new Set();
    let why = null;
    const spec = (s, how) => {
      if (typeof s !== 'string') return `${name}: ${how} of a computed specifier`;
      if (s.startsWith('.') || s.startsWith('/')) return null;
      return bareOk(s) ? null : `${name} imports ${s}`;
    };
    (function walk(n, p) {
      if (why || !n || typeof n.type !== 'string') return;
      parent.set(n, p);
      switch (n.type) {
        case 'ImportDeclaration': case 'ExportNamedDeclaration': case 'ExportAllDeclaration':
          if (n.source) why = spec(n.source.value, 'import'); break;
        case 'ImportExpression':
          why = spec(n.source && n.source.type === 'Literal' ? n.source.value : null, 'import()'); break;
        case 'CallExpression':
          if (n.callee.type === 'Identifier' && n.callee.name === 'require') {
            why = n.arguments.length === 1 && n.arguments[0].type === 'Literal' ? spec(n.arguments[0].value, 'require') : `${name}: dynamic require`;
          }
          break;
        case 'MetaProperty':
          if (n.meta.name === 'import') why = `${name} uses import.meta`; break;
        case 'MemberExpression':
          if (!n.computed && n.object.type === 'Identifier' && n.object.name === 'Math' && n.property.name === 'random') why = `${name} uses Math.random`;
          break;
        case 'Property':
          if (!n.computed && ((n.key.type === 'Identifier' && n.key.name === 'create') || (n.key.type === 'Literal' && n.key.value === 'create')) && isFn(n.value)) createFns.add(n.value);
          break;
        case 'MethodDefinition':
          if (!n.computed && n.key.name === 'create') createFns.add(n.value);
          break;
        default: break;
      }
      for (const k of Object.keys(n)) {
        if (k === 'parent') continue;
        const v = n[k];
        if (Array.isArray(v)) for (const c of v) walk(c, n);
        else if (v && typeof v === 'object' && typeof v.type === 'string') walk(v, n);
      }
    })(ast, null);
    if (why) return why;
    let sm;
    try { sm = tools.scope.analyze(ast, { ecmaVersion: 2022, sourceType: sourceType === 'commonjs' ? 'commonjs' : 'module', nodejsScope: sourceType === 'commonjs' }); } catch (e) { return `${name}: scope analysis failed`; }
    // State that can outlive one file: a binding of the module, or of a
    // function outside every create that a nested function (a closure, as a
    // factory returns) writes to. A binding inside a create is per file; one
    // written only by its own function is per call.
    const perFile = scope => {
      for (let s = scope; s; s = s.upper) if (createFns.has(s.block)) return true;
      return false;
    };
    const fnScope = scope => { let s = scope; while (s && s.type !== 'function' && s.type !== 'module' && s.type !== 'global') s = s.upper; return s; };
    const persistent = (v, ref) => {
      if (perFile(v.scope)) return false;
      const vf = fnScope(v.scope);
      if (!vf || vf.type !== 'function') return true;
      return fnScope(ref.from) !== vf;
    };
    for (const s of sm.scopes) {
      for (const ref of s.references) {
        const id = ref.identifier;
        const v = ref.resolved;
        if (!v) {
          if (IMPURE_GLOBALS.has(id.name)) return `${name} uses ${id.name}`;
          if (ref.isWrite()) return `${name} assigns the global ${id.name}`;
          continue;
        }
        if (!persistent(v, ref)) continue;
        if (ref.isWrite() && !ref.init) return `${name}: ${id.name} (outside create) is reassigned`;
        // Mutation through the binding: x.y = …, x[k]++, delete x.y, x.push(…), Object.assign(x, …).
        const p = parent.get(id);
        if (p && p.type === 'MemberExpression' && p.object === id) {
          const gp = parent.get(p);
          if (gp && ((gp.type === 'AssignmentExpression' && gp.left === p) || gp.type === 'UpdateExpression' ||
              (gp.type === 'UnaryExpression' && gp.operator === 'delete'))) return `${name}: ${id.name} (outside create) is mutated`;
          if (gp && gp.type === 'CallExpression' && gp.callee === p && !p.computed && MUTATORS.has(p.property.name)) return `${name}: ${id.name}.${p.property.name}() outside create state`;
        }
        if (p && p.type === 'CallExpression' && p.arguments[0] === id && p.callee.type === 'MemberExpression' &&
            p.callee.object.type === 'Identifier' && p.callee.object.name === 'Object') return `${name}: ${id.name} passed to Object.${p.callee.property.name}`;
      }
    }
    return null;
  }
  let localVerdict = { hash: null, why: null };
  /** Why the local code of this process is not pure (mode "local"), or null; any failure is a reason. */
  function localCodeImpure(eslintFile) {
    let locals;
    try { locals = localModules(); } catch (e) { return 'local modules unreadable'; }
    if (localVerdict.hash === locals.hash) return localVerdict.why;
    let why = null;
    try {
      const tools = toolsFor(eslintFile);
      for (const [f, text] of locals.sources) { why = moduleImpure(f, text, tools); if (why) break; }
    } catch (e) { why = 'cannot check local code'; }
    localVerdict = { hash: locals.hash, why };
    return why;
  }

  // ─── which rules may be cached ───────────────────────────────────────────

  // Plugins whose rules read only the file being linted (plus settings and
  // the installed packages, both in the key): prefix -> the rules of theirs
  // that do read other files (never cached).
  const PLUGINS = {
    'react/': [], 'react-hooks/': [], 'jsx-a11y/': [], 'react-refresh/': [], '@stylistic/': [], '@stylistic/js/': [], '@stylistic/ts/': [],
    '@stylistic/jsx/': [], '@typescript-eslint/': [], 'promise/': [], 'simple-import-sort/': [], 'unused-imports/': [], 'regexp/': [],
    'security/': [], 'eslint-comments/': [], '@eslint-community/eslint-comments/': [],
    'jest/': [], 'vitest/': [], 'testing-library/': [], 'jsdoc/': [], 'es-x/': [], 'no-only-tests/': [],
    '@next/next/': [],
    'unicorn/': ['no-unnecessary-polyfills', 'expiring-todo-comments', 'prefer-node-protocol'],
  };
  // eslint-plugin-import / import-x / n: only these single-file rules.
  const ONLY = {
    'import/': ['first', 'newline-after-import', 'exports-last', 'no-anonymous-default-export', 'no-default-export', 'no-named-export',
      'prefer-default-export', 'no-namespace', 'no-mutable-exports', 'no-amd', 'no-commonjs', 'unambiguous', 'no-empty-named-blocks',
      'group-exports', 'no-webpack-loader-syntax', 'dynamic-import-chunkname', 'max-dependencies', 'no-dynamic-require', 'no-absolute-path',
      'consistent-type-specifier-style', 'no-named-default'],
    'n/': ['callback-return', 'exports-style', 'global-require', 'handle-callback-err', 'no-callback-literal', 'no-exports-assign',
      'no-mixed-requires', 'no-new-require', 'no-path-concat', 'no-process-env', 'no-process-exit', 'no-sync', 'process-exit-as-throw',
      'no-restricted-import', 'no-restricted-require', 'prefer-global/buffer', 'prefer-global/console', 'prefer-global/process',
      'prefer-global/text-decoder', 'prefer-global/text-encoder', 'prefer-global/url', 'prefer-global/url-search-params',
      'prefer-promises/dns', 'prefer-promises/fs'],
  };
  ONLY['import-x/'] = ONLY['import/'];
  ONLY['node/'] = ONLY['n/'];
  const PAGES_RULE = '@next/next/no-html-link-for-pages';

  /** 'pure' | 'local' (allowed only in mode "local", after the code check) | 'unknown' for a rule name. */
  function knownPure(name, builtins) {
    if (!name.includes('/')) return builtins && builtins.has(name) ? 'pure' : 'unknown';
    for (const [p, rules] of Object.entries(ONLY)) if (name.startsWith(p)) return rules.includes(name.slice(p.length)) ? 'pure' : 'unknown';
    const prefix = Object.keys(PLUGINS).filter(p => name.startsWith(p)).sort((a, b) => b.length - a.length)[0];
    if (prefix) return PLUGINS[prefix].includes(name.slice(prefix.length)) ? 'unknown' : 'pure';
    return 'local';
  }

  const sevOf = v => (Array.isArray(v) ? v[0] : v);
  const enabled = v => { const s = sevOf(v); return s !== 0 && s !== 'off' && s !== '0' && s !== undefined; };
  const parserOptionsOf = c => (c && c.languageOptions && c.languageOptions.parserOptions) || (c && c.parserOptions) || {};
  const typed = po => !!(po && (po.project || po.projectService || po.programs || po.EXPERIMENTAL_useProjectService));

  function ruleDef(config, name) {
    try { if (typeof config.getRuleDefinition === 'function') { const d = config.getRuleDefinition(name); if (d) return d; } } catch (e) { /* fall through */ }
    const plugins = (config && config.plugins) || {};
    const i = name.lastIndexOf('/');
    if (i < 0) return null;
    const pid = name.slice(0, i), rid = name.slice(i + 1);
    const p = plugins[pid] || plugins[pid.replace(/^(@[^/]+)$/, '$1/eslint-plugin')] || plugins[`eslint-plugin-${pid}`];
    const defn = p && (p.definition || p);
    return (defn && defn.rules && defn.rules[rid]) || null;
  }
  const createOf = d => (typeof d === 'function' ? d : d && typeof d.create === 'function' ? d.create : null);

  // Parsers that read only the code they are given (with these options).
  const PARSERS = new Set(['espree', 'typescript-eslint/parser', '@typescript-eslint/parser', 'jsonc-eslint-parser', 'yaml-eslint-parser', 'toml-eslint-parser']);
  function parserReason(config) {
    const lo = (config && config.languageOptions) || {};
    let p = lo.parser !== undefined ? lo.parser : config && config.parser;
    if (p === undefined || p === null) return null;   // ESLint's default, espree
    if (typeof p === 'string') return /^espree$/.test(p) ? null : `parser ${p}`;
    if (p.definition) p = p.definition;
    const name = (p.meta && p.meta.name) || p.name;
    for (const k of ['parse', 'parseForESLint']) if (typeof p[k] === 'function' && definedIn(p[k])) return 'a local parser';
    if (PARSERS.has(name)) return null;
    if (name === '@babel/eslint-parser') {
      const po = parserOptionsOf(config);
      const b = po.babelOptions || {};
      // Otherwise Babel reads babel.config.* / .babelrc, which the cache does not see.
      if (po.requireConfigFile === false && b.babelrc === false && b.configFile === false) return null;
      return '@babel/eslint-parser reads Babel config files (needs requireConfigFile, babelrc and configFile false)';
    }
    return `parser ${name || 'unnamed'} is not known to read only its input`;
  }
  let jsLanguages = new Map();
  function languageReason(config, eslintFile) {
    const lang = config && config.language;
    if (lang === undefined || lang === null || lang === 'js/js') return null;
    const root = pkgRoot(eslintFile);
    if (!jsLanguages.has(root)) {
      let js = null;
      try { js = require(path.join(root, 'lib', 'languages', 'js', 'index.js')); } catch (e) { js = null; }
      jsLanguages.set(root, js);
    }
    return lang === jsLanguages.get(root) ? null : 'a language other than JavaScript';
  }

  const reasonMemo = new WeakMap();
  /**
   * Why a file with this config must not use the cache, or null. `ctx`: the
   * ESLint the cache belongs to ({ builtins, file }).
   */
  function unsafeReason(config, ctx) {
    if (config && typeof config === 'object' && reasonMemo.has(config)) return reasonMemo.get(config);
    let why = null;
    const po = parserOptionsOf(config);
    if (config && config.processor) why = 'a processor is configured';
    else if (typed(po) || typed(po.parserOptions)) why = 'type-aware (parserOptions.project/projectService)';
    else why = parserReason(config) || (ctx.file ? languageReason(config, ctx.file) : null);
    let local = false;
    for (const [name, v] of Object.entries((config && config.rules) || {})) {
      if (why) break;
      if (!enabled(v)) continue;
      const k = knownPure(name, ctx.builtins);
      if (k === 'unknown') { why = `rule ${name} is not known to read only its file`; break; }
      if (name === PAGES_RULE) {
        const opt = Array.isArray(v) ? v[1] : undefined;
        if (opt !== undefined && typeof opt !== 'string') { why = `${PAGES_RULE} with a pages-directory list`; break; }
      }
      const create = createOf(ruleDef(config, name));
      const isLocal = !!(create && definedIn(create));
      // A known name counts only when its code is not a local file (a local
      // plugin registered under a known plugin's name is local).
      if (k === 'pure' && !isLocal) continue;
      // Any other name must be the repository's own code; a package we do not know: refused.
      if (!isLocal) { why = `rule ${name} is not known to read only its file`; break; }
      local = true;
    }
    if (!why && local) {
      if (mode !== 'local') why = 'a local rule (the repository is not listed with =local)';
      else why = ctx.file ? localCodeImpure(ctx.file) : 'cannot check local code';
      if (why && mode === 'local') why = `local code: ${why}`;
    }
    if (config && typeof config === 'object') reasonMemo.set(config, why);
    return why;
  }

  // Inline configuration in a file (/* eslint rule: … */, /* global */, /*
  // exported */, eslint-env) changes its rules and globals where the checks
  // above do not look: such a file is linted every time.
  const INLINE = /\/\*\s*(?:eslint\s|eslint-env\b|globals?\s|exported\s)|\/\/\s*eslint-env\b/;
  const inlineMemo = new Map();
  function inlineConfig(filePath) {
    if (inlineMemo.has(filePath)) return inlineMemo.get(filePath);
    let r;
    try { r = INLINE.test(fs.readFileSync(filePath, 'utf8')); } catch (e) { r = true; }
    inlineMemo.set(filePath, r);
    return r;
  }

  // ─── what an entry depends on besides the file and ESLint's config hash ──

  function codeOf(x) {
    if (!x) return 'none';
    if (typeof x === 'function') return src(x);
    if (typeof x !== 'object') return String(x);
    // eslintrc: { definition, filePath, id } for parsers and plugins.
    if (x.definition && typeof x.definition === 'object') return `${x.filePath || x.id || ''}\n${codeOf(x.definition)}`;
    const fns = [];
    for (const k of Object.keys(x).sort()) if (typeof x[k] === 'function') fns.push(k + ':' + src(x[k]));
    let meta = '';
    try { meta = JSON.stringify(x.meta || null); } catch (e) { meta = 'meta?'; }
    return fns.join('\n') + '\n' + meta;
  }
  function processorOf(config) {
    const p = config && config.processor;
    if (typeof p !== 'string') return codeOf(p);
    // eslintrc / flat "plugin/name": the plugin's processor object.
    const i = p.lastIndexOf('/');
    const plugins = (config && config.plugins) || {};
    const pl = i > 0 && plugins[p.slice(0, i)];
    const defn = pl && (pl.definition || pl);
    return p + ':' + codeOf(defn && defn.processors && defn.processors[p.slice(i + 1)]);
  }

  let otherCwd = false;   // an ESLint was given a cwd of its own: the rule's root is not known here
  // The rule lists the route files under pages/ and app/ of each Next.js root
  // directory (names only): fingerprint that listing.
  function routeListing(config, ruleOptions) {
    if (otherCwd) throw new Error('ESLint cwd differs from the process cwd');
    const cwd = process.cwd();
    const custom = Array.isArray(ruleOptions) ? ruleOptions[1] : undefined;
    const rootDir = config && config.settings && config.settings.next && config.settings.next.rootDir;
    if (typeof rootDir === 'string' ? /[*?[\]{}!]/.test(rootDir) : Array.isArray(rootDir) && rootDir.some(d => typeof d !== 'string' || /[*?[\]{}!]/.test(d))) {
      throw new Error('settings.next.rootDir is a glob');
    }
    const roots = typeof rootDir === 'string' ? [rootDir] : Array.isArray(rootDir) ? rootDir : [cwd];
    const dirs = [];
    if (typeof custom === 'string') dirs.push(custom);
    for (const r of roots) for (const d of (typeof custom === 'string' ? ['app', 'src/app'] : ['pages', 'src/pages', 'app', 'src/app'])) dirs.push(path.join(r, d));
    const out = [];
    let n = 0;
    const walk = (d, rel) => {
      let ents;
      try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { out.push(rel + ' -'); return; }
      ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of ents) {
        if (++n > 50000) throw new Error('route listing too large');
        out.push(rel + '/' + e.name + (e.isDirectory() ? '/' : ''));
        if (e.isDirectory()) walk(path.join(d, e.name), rel + '/' + e.name);
      }
    };
    for (const d of dirs) walk(path.resolve(cwd, d), d);
    return out.join('\n');
  }

  const depMemo = new WeakMap();
  /** Hash of the code and outside inputs this config's results depend on; throws when it cannot be known. */
  function depsOf(config) {
    const locals = localModules();
    const memo = config && typeof config === 'object' ? depMemo.get(config) : null;
    if (memo && memo.local === locals.hash) return memo.h;
    const parts = ['local:' + locals.hash];
    const lo = (config && config.languageOptions) || {};
    parts.push('parser:' + codeOf(lo.parser || (config && config.parser)));
    parts.push('processor:' + processorOf(config));
    parts.push('language:' + codeOf(config && config.language));
    for (const name of Object.keys((config && config.rules) || {}).sort()) {
      const v = config.rules[name];
      if (!enabled(v)) continue;
      parts.push(name + ':' + codeOf(ruleDef(config, name)));
      if (name === PAGES_RULE) parts.push('routes:' + routeListing(config, v));
    }
    const h = sha(...parts);
    if (config && typeof config === 'object') depMemo.set(config, { local: locals.hash, h });
    return h;
  }

  // ─── LintResultCache: refuse unsafe files, record dependencies ───────────

  const ours = new Map();          // cache file -> { builtins } for caches this preload created
  const patchedRoots = new Set();  // ESLint installs whose LintResultCache is patched
  const skipped = new Map();       // reason -> count (debug)

  // Where ESLint keeps a file's results in its descriptor, and so where the
  // dependency hash must go to be saved with them: meta.data from ESLint 10
  // (file-entry-cache 10+), meta itself before.
  function entryOf(d) {
    if (!d || !d.meta) return null;
    if (d.meta.data && typeof d.meta.data === 'object') return d.meta.data;
    return d.meta;
  }
  // The file descriptor ESLint itself looked up while running `fn`. Asking
  // file-entry-cache again is not the same: for a file it has no entry for,
  // every call hands out a fresh descriptor, dropping what was just set.
  function withDescriptor(lrc, fn) {
    const fec = lrc.fileEntryCache;
    const orig = fec.getFileDescriptor;
    let d = null;
    fec.getFileDescriptor = function () { d = orig.apply(this, arguments); return d; };
    try { return { value: fn(), d }; } finally { fec.getFileDescriptor = orig; }
  }

  function patchResultCache(LRC, file) {
    const proto = LRC && LRC.prototype;
    if (!proto || typeof proto.getValidCachedLintResults !== 'function' || typeof proto.setCachedLintResults !== 'function') return;
    if (proto.__ciPatched) { patchedRoots.add(pkgRoot(file)); return; }
    const getValid = proto.getValidCachedLintResults;
    const set = proto.setCachedLintResults;
    const refuse = (lrc, config, filePath) => {
      if (mode === 'all') return null;
      let why;
      try { why = unsafeReason(config, ours.get(lrc.cacheFileLocation)) || (inlineConfig(filePath) ? 'inline configuration comment' : null); } catch (e) { why = 'config unreadable'; }
      if (why) skipped.set(why, (skipped.get(why) || 0) + 1);
      return why;
    };
    proto.getValidCachedLintResults = function (filePath, config) {
      if (!ours.has(this.cacheFileLocation)) return getValid.apply(this, arguments);
      try {
        if (refuse(this, config, filePath)) return null;
        const { value: results, d } = withDescriptor(this, () => getValid.apply(this, arguments));
        if (!results) return results;
        return entryOf(d) && entryOf(d).ciDeps === depsOf(config) ? results : null;
      } catch (e) { return null; }
    };
    proto.setCachedLintResults = function (filePath, config) {
      if (!ours.has(this.cacheFileLocation)) return set.apply(this, arguments);
      let d = null;
      try {
        if (refuse(this, config, filePath)) return undefined;
        const deps = depsOf(config);
        d = withDescriptor(this, () => set.apply(this, arguments)).d;
        const e = entryOf(d);
        if (e && e.results) e.ciDeps = deps;
      } catch (err) {
        // Unknown dependencies: make sure nothing of this file is reused.
        const e = entryOf(d);
        if (e) e.ciDeps = 'unknown';
      }
      return undefined;
    };
    Object.defineProperty(proto, '__ciPatched', { value: true });
    patchedRoots.add(pkgRoot(file));
  }

  // ─── the cache file: key, download, upload ───────────────────────────────

  const LOCKS = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json'];
  /** Every lockfile, package.json and tsconfig.json from cwd to the filesystem root. */
  function projectFiles(cwd) {
    const parts = [];
    for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
      for (const f of [...LOCKS, 'package.json', 'tsconfig.json']) {
        let b;
        try { b = fs.readFileSync(path.join(d, f)); } catch (e) { continue; }
        parts.push(path.join(d, f), b);
      }
      if (path.dirname(d) === d) break;
    }
    return sha(...parts);
  }
  const CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', 'eslint.config.mts', 'eslint.config.cts',
    '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yaml', '.eslintrc.yml', '.eslintrc.json', '.eslintrc'];
  /** The config file ESLint will use from this cwd, or null. */
  function configFile(o, cwd) {
    if (typeof o.overrideConfigFile === 'string') return path.resolve(cwd, o.overrideConfigFile);
    for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
      for (const f of CONFIGS) if (fs.existsSync(path.join(d, f))) return path.join(d, f);
      if (path.dirname(d) === d) return null;
    }
  }
  function keyOf(o, eslintVersion, cfgFile) {
    const cwd = o.cwd || process.cwd();
    const opts = JSON.stringify(o, (k, v) => (/^cache/.test(k) ? undefined : typeof v === 'function' ? 'fn:' + src(v) : v));
    let cfg = 'noconfig';
    if (cfgFile) { try { cfg = cfgFile + ':' + sha(fs.readFileSync(cfgFile)); } catch (e) { cfg = 'unreadable'; } }
    return sha('v2', mode, opts, path.resolve(cwd), projectFiles(cwd), cfg, eslintVersion, process.version).slice(0, 40);
  }
  const fileHash = f => { try { return sha(fs.readFileSync(f)); } catch (e) { return 'none'; } };

  const spent = { get: 0, put: 0 };
  // The cache failed to answer: no more tries from any process of this job for a while.
  const downMark = () => path.join(cacheDir(), 'cache-down');
  const cacheDown = () => { try { return Date.now() - fs.statSync(downMark()).mtimeMs < 5 * 60000; } catch (e) { return false; } };
  const markDown = () => { try { fs.writeFileSync(downMark(), ''); } catch (e) { /* best effort */ } };

  /** Fetch the cache file into `loc`: true, or why not (and no file). Synchronous: the ESLint constructor reads it. */
  function download(key, loc) {
    const missMark = `${loc}.miss`;
    if (fs.existsSync(missMark)) return 'miss (remembered)';
    if (cacheDown()) return 'cache down (remembered)';
    const left = GET_BUDGET_MS - spent.get;
    if (left < 500) return 'time budget spent';
    const part = `${loc}.${process.pid}.part`;
    const t0 = Date.now();
    try {
      const r = require('child_process').spawnSync('curl', ['-sS', '-o', part, '-w', '%{http_code}', '--connect-timeout', '0.5',
        '--max-time', String(Math.min(3, left / 1000)), '--max-filesize', String(MAX_BYTES), `${base}/${key}`],
      { stdio: ['ignore', 'pipe', 'ignore'], timeout: left + 500 });
      const code = String(r.stdout || '').trim();
      if (r.status !== 0 || code !== '200') {
        try { fs.unlinkSync(part); } catch (e) { /* none */ }
        if (r.status === 0 && code === '404') { try { fs.writeFileSync(missMark, ''); } catch (e) { /* best effort */ } return 'miss'; }
        if (r.status !== 0 || code === '000') markDown();
        return `cache answered ${code || 'nothing'} (curl ${r.status})`;
      }
      JSON.parse(fs.readFileSync(part, 'utf8'));   // a corrupt or truncated file must never reach ESLint
      fs.renameSync(part, loc);
      return true;
    } catch (e) {
      try { fs.unlinkSync(part); } catch (e2) { /* none */ }
      return 'unusable download';
    } finally { spent.get += Date.now() - t0; }
  }

  async function upload(st) {
    const t0 = Date.now();
    try {
      if (typeof fetch !== 'function' || cacheDown()) return;
      const left = PUT_BUDGET_MS - spent.put;
      if (left < 500) { say('upload time budget spent'); return; }
      const after = fileHash(st.loc);
      if (after === 'none' || after === st.before) { say(`nothing new to save (${st.key})`); return; }
      const body = fs.readFileSync(st.loc);
      if (body.length > MAX_BYTES) { say(`cache file ${body.length} bytes, over the cap; not saved`); return; }
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), Math.min(3000, left));
      try {
        const r = await fetch(`${base}/${st.key}`, { method: 'PUT', body, headers: { 'content-type': 'application/json' }, signal: ac.signal });
        say(`saved ${body.length} bytes: ${r.status}`);
        try { await r.arrayBuffer(); } catch (e) { /* ignore */ }
      } finally { clearTimeout(t); }
      st.before = after;
    } catch (e) { say(`save failed: ${e && e.message}`); markDown(); } finally { spent.put += Date.now() - t0; }
  }

  function eslintVersionOf(file) {
    try { return JSON.parse(fs.readFileSync(path.join(pkgRoot(file), 'package.json'), 'utf8')).version || '?'; } catch (e) { return '?'; }
  }
  const builtinsMemo = new Map();
  /** Core rule names of the ESLint at `file`; null when unknown (then no core rule counts as known). */
  function builtinsOf(file) {
    const root = pkgRoot(file);
    if (!builtinsMemo.has(root)) {
      let names = null;
      try { names = new Set(require(path.join(root, 'lib', 'unsupported-api.js')).builtinRules.keys()); } catch (e) { names = null; }
      builtinsMemo.set(root, names);
    }
    return builtinsMemo.get(root);
  }

  /** The options to construct ESLint with, plus this file's state; null to leave ESLint alone. */
  function plan(options, file) {
    if (options === undefined) options = {};
    if (!options || typeof options !== 'object') return null;
    // The caller's own cache: hands off. (The CLI always passes cacheLocation,
    // .eslintcache by default, so only `cache` says the caller chose one.)
    if (options.cache) return null;
    if (options.concurrency !== undefined && options.concurrency !== 'off') { say('multithread linting; cache off'); return null; }
    if (!patchedRoots.has(pkgRoot(file))) { say('ESLint result cache not recognised; cache off'); return null; }
    // Without a load hook, an ESM config's local imports are invisible.
    if (!watchModules()) { say(`this Node (${process.version}) has no module.registerHooks; cache off`); return null; }
    const cwd = options.cwd || process.cwd();
    const cfgFile = configFile(options, cwd);
    // A TypeScript config may load its imports through a transpiler the hook does not see.
    if (cfgFile && /\.[cm]?ts$/.test(cfgFile)) { say('TypeScript config file; cache off'); return null; }
    if (options.cwd && path.resolve(options.cwd) !== process.cwd()) otherCwd = true;
    const builtins = builtinsOf(file);
    fs.mkdirSync(cacheDir(), { recursive: true });
    const key = keyOf(options, eslintVersionOf(file), cfgFile);
    const loc = path.join(cacheDir(), `eslint-${key}.json`);
    if (!fs.existsSync(loc)) { const r = download(key, loc); say(r === true ? `restored ${key}` : `no saved cache for ${key}: ${r}`); }
    return { options: { ...options, cache: true, cacheStrategy: 'content', cacheLocation: loc }, st: { key, loc, before: fileHash(loc) }, builtins };
  }

  function wrapESLint(Base, file) {
    const state = new WeakMap();
    class ESLint extends Base {
      constructor(options, ...rest) {
        let p = null;
        try { p = plan(options, file); } catch (e) { p = null; }
        if (!p) { super(options, ...rest); return; }
        try {
          ours.set(p.options.cacheLocation, { builtins: p.builtins, file });
          super(p.options, ...rest);
        } catch (e) {
          // Whatever went wrong with the cache, ESLint as the caller asked.
          ours.delete(p.options.cacheLocation);
          try { fs.unlinkSync(p.options.cacheLocation); } catch (e2) { /* none */ }
          say(`construct with cache failed (${e && e.message}); cache off`);
          super(options, ...rest);
          return;
        }
        state.set(this, p.st);
      }
      async lintFiles(...args) {
        const results = await super.lintFiles(...args);
        const st = state.get(this);
        if (st) {
          if (debug && skipped.size) say(`not cached: ${[...skipped].map(([k, v]) => `${v} x ${k}`).join(', ')}`);
          await upload(st);
        }
        return results;
      }
    }
    try { Object.defineProperty(ESLint, 'name', { value: Base.name }); } catch (e) { /* cosmetic */ }
    return ESLint;
  }

  const load = Module._load;
  const wrapped = new WeakSet();
  Module._load = function (request, parent, isMain) {
    const exp = load.apply(this, arguments);
    try {
      if (!exp || (typeof exp !== 'object' && typeof exp !== 'function') || wrapped.has(exp)) return exp;
      const looksLikeCache = typeof exp === 'function' && exp.prototype && typeof exp.prototype.setCachedLintResults === 'function';
      const hasClass = typeof exp.ESLint === 'function' || typeof exp.FlatESLint === 'function';
      if (!looksLikeCache && !hasClass) return exp;
      const file = Module._resolveFilename(request, parent, isMain);
      if (looksLikeCache && RESULT_CACHE.test(file)) { wrapped.add(exp); patchResultCache(exp, file); return exp; }
      if (hasClass && ESLINT_CLASS.test(file)) {
        wrapped.add(exp);
        // Watch module loads from here on: the config and its plugins load after this.
        watchModules();
        for (const k of ['ESLint', 'FlatESLint']) {
          if (typeof exp[k] === 'function') {
            const W = wrapESLint(exp[k], file);
            try { exp[k] = W; } catch (e) { /* frozen exports: leave ESLint alone */ }
          }
        }
      }
    } catch (e) { /* never in the way */ }
    return exp;
  };

  if (env.CI_ESLINT_CACHE_TEST === '1') {
    module.exports = { unsafeReason, knownPure, moduleImpure, toolsFor };
  }
})();
