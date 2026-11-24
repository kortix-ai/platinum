// Test report parsers: JUnit XML (what Jest, Vitest, pytest, Gradle, Maven
// Surefire, PHPUnit, mocha and most others write), `go test -json`, and TAP.
// Each turns one report file into a flat list of results; ingest.ts does
// the rest. Pure functions, no I/O, so the fixtures in runners/tests/fixtures
// pin every dialect.
//
// No XML dependency: JUnit files are simple (elements, attributes, text,
// CDATA, entities) and the reporters disagree on everything else, so a small
// tolerant reader that never resolves external entities (no XXE) and keeps
// only a bounded amount of text per element is safer than a full parser.

export type TestStatus = 'passed' | 'failed' | 'skipped';
export type TestResult = {
  /** The class, package or file the test belongs to; with `name`, the test's identity. */
  suite: string;
  name: string;
  file: string | null;
  status: TestStatus;
  durationMs: number | null;
  /** Failure (or skip) message and the start of the stack, truncated. */
  message: string | null;
  /** Failed attempts the framework retried within this report. */
  retries: number;
  /** Passed only after failing within this report (Surefire's flakyFailure). */
  flaky: boolean;
};
export type Format = 'junit' | 'gojson' | 'tap';
export const FORMATS: readonly Format[] = ['junit', 'gojson', 'tap'];

export class ParseError extends Error {}

export const MESSAGE_MAX = 4000;
const truncate = (s: string | null | undefined, n = MESSAGE_MAX): string | null => {
  const t = s?.replace(/\r\n?/g, '\n').trim();
  if (!t) return null;
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** What a report body is, from its content (the file name is only a hint). */
export function detectFormat(body: string, filename = ''): Format | null {
  const head = body.replace(/^﻿/, '').trimStart();
  if (head.startsWith('<')) return 'junit';
  const first = head.split('\n', 1)[0] ?? '';
  if (first.startsWith('{') && /"Action"\s*:/.test(head.slice(0, 4096))) return 'gojson';
  if (/^(TAP version \d+|1\.\.\d+|(not )?ok\b)/m.test(head.slice(0, 4096))) return 'tap';
  if (/\.xml$/i.test(filename)) return 'junit';
  return null;
}

/** `filename` names a TAP file's top-level suite (TAP has no suite of its own). */
export function parseReport(body: string, format: Format, filename = ''): TestResult[] {
  switch (format) {
    case 'junit': return parseJUnit(body);
    case 'gojson': return parseGoJson(body);
    case 'tap': return parseTap(body, filename.replace(/^.*\//, '').replace(/\.tap$/i, ''));
  }
}

// ─── a small XML reader ────────────────────────────────────────────────────

export type XmlNode = { name: string; attrs: Record<string, string>; children: XmlNode[]; text: string };

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const decode = (s: string) => s.indexOf('&') < 0 ? s : s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
  if (e[0] === '#') {
    const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  }
  return ENTITIES[e.toLowerCase()] ?? m;
});
// Only the local name: <ns:testcase> is a testcase.
const localName = (n: string) => n.slice(n.lastIndexOf(':') + 1);
const WS = /\s/;

export const XML_DEPTH_MAX = 256;
export const XML_ELEMENTS_MAX = 500_000;

/**
 * The name="value" and name='value' attributes of a start tag's `body` from
 * `from` on, into `attrs`; anything else between them is skipped. What the
 * regex /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g matched, in one pass: that
 * regex retried every suffix of a long run without '=' (quadratic).
 */
function readAttrs(body: string, from: number, attrs: Record<string, string>): void {
  const n = body.length;
  const lastQuote: Record<string, number> = { '"': body.lastIndexOf('"'), "'": body.lastIndexOf("'") };
  let k = from;
  while (k < n) {
    while (k < n && (body[k] === '=' || WS.test(body[k]!))) k++;
    const start = k;
    while (k < n && body[k] !== '=' && !WS.test(body[k]!)) k++;
    if (k === start) break;
    let p = k;
    while (p < n && WS.test(body[p]!)) p++;
    if (body[p] !== '=') continue;
    p++;
    while (p < n && WS.test(body[p]!)) p++;
    const q = body[p];
    if (q !== '"' && q !== "'") continue;
    // No closing quote anywhere after p: known without scanning to the end.
    const close = lastQuote[q]! > p ? body.indexOf(q, p + 1) : -1;
    if (close < 0) continue;
    attrs[localName(body.slice(start, k))] = decode(body.slice(p + 1, close));
    k = close + 1;
  }
}

/**
 * Elements, attributes and text; comments, processing instructions and
 * DOCTYPE skipped (entities are never expanded beyond the five predefined
 * and numeric ones). Tolerant: a mismatched close tag closes up to its
 * opener, and a truncated file yields what was read. Text is kept up to
 * `textCap` characters per element (system-out can be megabytes).
 *
 * Linear in the input: an upload is parsed on the API's event loop, so no
 * step may rescan what an earlier one read. Nesting deeper than XML_DEPTH_MAX
 * or more than XML_ELEMENTS_MAX elements is a ParseError (no test report
 * comes near either; a few KB of gzip can, and costs ~300 bytes an element).
 */
export function parseXml(src: string, textCap = 16_384): XmlNode {
  const root: XmlNode = { name: '#document', attrs: {}, children: [], text: '' };
  const stack: XmlNode[] = [root];
  // How many elements of each name are open: a stray close tag is known
  // without scanning the stack.
  const open = new Map<string, number>();
  let elements = 0;
  const top = () => stack[stack.length - 1]!;
  const addText = (t: string) => {
    const n = top();
    if (n === root || n.text.length >= textCap) return;
    n.text += t.slice(0, textCap - n.text.length);
  };
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { addText(decode(src.slice(i))); break; }
    if (lt > i) addText(decode(src.slice(i, lt)));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? src.length : end + 3;
    } else if (src.startsWith('<![CDATA[', lt)) {
      const end = src.indexOf(']]>', lt + 9);
      addText(src.slice(lt + 9, end < 0 ? src.length : end));
      i = end < 0 ? src.length : end + 3;
    } else if (src.startsWith('<?', lt)) {
      const end = src.indexOf('?>', lt + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (src.startsWith('<!', lt)) {
      // DOCTYPE, possibly with an internal subset: skipped, never expanded.
      // The subset's '[' is looked for only before the '>', never to the end.
      const gt = src.indexOf('>', lt);
      const bracket = gt < 0 ? -1 : src.slice(lt, gt).indexOf('[');
      const end = bracket >= 0 ? src.indexOf(']>', lt + bracket) : gt - 1;
      i = end < 0 ? src.length : end + 2;
    } else if (src[lt + 1] === '/') {
      const gt = src.indexOf('>', lt);
      const name = localName(src.slice(lt + 2, gt < 0 ? src.length : gt).trim());
      // Close up to the matching opener; a stray close tag is ignored.
      if (open.get(name)) {
        let at = stack.length - 1;
        while (stack[at]!.name !== name) at--;
        for (let k = at; k < stack.length; k++) open.set(stack[k]!.name, open.get(stack[k]!.name)! - 1);
        stack.length = at;
      }
      i = gt < 0 ? src.length : gt + 1;
    } else if (src[lt + 1] === '>' || WS.test(src[lt + 1] ?? '')) {
      // "< " or "<>" is not a tag: text, without looking for its '>'.
      addText('<');
      i = lt + 1;
    } else {
      // A start tag: find its end outside quoted attribute values.
      let j = lt + 1;
      let q = '';
      for (; j < src.length; j++) {
        const c = src[j]!;
        if (q) { if (c === q) q = ''; } else if (c === '"' || c === "'") q = c; else if (c === '>') break;
      }
      if (j >= src.length) break; // truncated mid-tag
      let body = src.slice(lt + 1, j);
      const selfClosing = body.endsWith('/');
      if (selfClosing) body = body.slice(0, -1);
      const m = /^[^\s/>]+/.exec(body);
      if (!m) { addText('<'); i = lt + 1; continue; }
      if (++elements > XML_ELEMENTS_MAX) throw new ParseError(`more than ${XML_ELEMENTS_MAX} elements`);
      const node: XmlNode = { name: localName(m[0]), attrs: {}, children: [], text: '' };
      readAttrs(body, m[0].length, node.attrs);
      top().children.push(node);
      if (!selfClosing) {
        if (stack.length > XML_DEPTH_MAX) throw new ParseError(`elements nested more than ${XML_DEPTH_MAX} deep`);
        stack.push(node);
        open.set(node.name, (open.get(node.name) ?? 0) + 1);
      }
      i = j + 1;
    }
  }
  if (!root.children.length) throw new ParseError('no XML element found');
  return root;
}

// ─── JUnit ─────────────────────────────────────────────────────────────────

/** "1.5", "1,234.5" (Surefire's locale grouping), "" → milliseconds or null. */
export function secondsToMs(v: string | undefined): number | null {
  if (v == null || v.trim() === '') return null;
  const n = Number(v.trim().replace(/,(?=\d{3}(\D|$))/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 1000) : null;
}

const FAILED = new Set(['failure', 'error']);
const SKIPPED = new Set(['skipped', 'ignored', 'disabled']);
// Surefire with rerunFailingTestsCount: flaky* = failed then passed;
// rerun* = a retry that failed again (the testcase also carries a failure).
const FLAKY = new Set(['flakyfailure', 'flakyerror']);
const RERUN = new Set(['rerunfailure', 'rerunerror']);

const messageOf = (n: XmlNode) => {
  const head = [n.attrs.type, n.attrs.message].filter(Boolean).join(': ');
  const body = n.text.trim();
  // Many reporters put the message in both: don't say it twice.
  if (head && body && !(n.attrs.message && body.includes(n.attrs.message))) return `${head}\n${body}`;
  return body || head;
};

type SuiteCtx = { name: string; file: string | null };

export function parseJUnit(body: string): TestResult[] {
  const doc = parseXml(body);
  const out: TestResult[] = [];
  const walk = (n: XmlNode, ctx: SuiteCtx) => {
    for (const c of n.children) {
      const tag = c.name.toLowerCase();
      if (tag === 'testcase') out.push(testcase(c, ctx));
      else if (tag === 'testsuite' || tag === 'testsuites') {
        walk(c, { name: c.attrs.name ?? ctx.name, file: c.attrs.file ?? c.attrs.filepath ?? ctx.file });
      } else if (tag !== 'properties' && tag !== 'system-out' && tag !== 'system-err') walk(c, ctx);
    }
  };
  walk(doc, { name: '', file: null });
  const rootTag = doc.children.find(c => c.name)?.name.toLowerCase();
  if (!out.length && rootTag !== 'testsuites' && rootTag !== 'testsuite') throw new ParseError(`not a JUnit report (root <${rootTag}>)`);
  return out;
}

function testcase(c: XmlNode, ctx: SuiteCtx): TestResult {
  const kids = c.children.map(k => [k.name.toLowerCase(), k] as const);
  const fail = kids.find(([t]) => FAILED.has(t))?.[1];
  const skip = kids.find(([t]) => SKIPPED.has(t))?.[1];
  const flaky = kids.filter(([t]) => FLAKY.has(t)).map(([, k]) => k);
  const reruns = kids.filter(([t]) => RERUN.has(t)).length;
  // Bazel and some xunit writers say it in an attribute instead.
  const attr = (c.attrs.status ?? c.attrs.result ?? '').toLowerCase();
  let status: TestStatus = 'passed';
  if (fail || ['failed', 'fail', 'error'].includes(attr)) status = 'failed';
  else if (skip || ['skipped', 'notrun', 'disabled', 'ignored'].includes(attr)) status = 'skipped';
  // jest-junit's default writes "<describe> <title>" as both classname and
  // name: then the suite (the file's describe) is the better grouping.
  const raw = c.attrs.classname ?? c.attrs.class ?? '';
  const classname = raw === c.attrs.name && ctx.name ? '' : raw;
  return {
    suite: classname || ctx.name,
    name: c.attrs.name || '(unnamed)',
    file: c.attrs.file ?? c.attrs.filepath ?? ctx.file,
    status,
    durationMs: secondsToMs(c.attrs.time),
    message: truncate(fail ? messageOf(fail) : skip ? messageOf(skip) : flaky[0] ? messageOf(flaky[0]) : null),
    retries: flaky.length + reruns,
    flaky: status === 'passed' && flaky.length > 0,
  };
}

// ─── go test -json ─────────────────────────────────────────────────────────

type GoEvent = { Action?: string; Package?: string; Test?: string; Elapsed?: number; Output?: string };

/**
 * test2json events: a result per pass / fail / skip that names a test
 * (subtests are tests of their own, "TestX/case"); output lines in between
 * become the message of a failure or skip. Package-level results are not
 * tests. `-count=N` reports a test N times: N results.
 */
export function parseGoJson(body: string): TestResult[] {
  const out: TestResult[] = [];
  const output = new Map<string, string[]>();
  let events = 0;
  for (const line of body.split('\n')) {
    if (!line.startsWith('{')) continue;
    let e: GoEvent;
    try { e = JSON.parse(line) as GoEvent; } catch { continue; }
    if (typeof e.Action !== 'string') continue;
    events++;
    if (!e.Test) continue;
    const key = `${e.Package ?? ''}\0${e.Test}`;
    if (e.Action === 'output' && e.Output) {
      const buf = output.get(key) ?? [];
      // Bounded: a chatty test logs thousands of lines; the end matters most
      // for a failure, but its first lines say where it was.
      if (buf.length < 200) buf.push(e.Output); else buf[199] = e.Output;
      output.set(key, buf);
    } else if (e.Action === 'pass' || e.Action === 'fail' || e.Action === 'skip') {
      const status: TestStatus = e.Action === 'pass' ? 'passed' : e.Action === 'fail' ? 'failed' : 'skipped';
      const lines = (output.get(key) ?? []).filter(l => !/^\s*(=== (RUN|PAUSE|CONT|NAME)|--- (PASS|FAIL|SKIP))\b/.test(l));
      output.delete(key);
      out.push({
        suite: e.Package ?? '', name: e.Test, file: null, status,
        durationMs: typeof e.Elapsed === 'number' ? Math.round(e.Elapsed * 1000) : null,
        message: status === 'passed' ? null : truncate(lines.join('')),
        retries: 0, flaky: false,
      });
    }
  }
  if (!events) throw new ParseError('no go test -json events');
  return out;
}

// ─── TAP ───────────────────────────────────────────────────────────────────

/** A TAP line longer than this is read up to here (a name of 8 KiB is no test's). */
export const TAP_LINE_MAX = 8192;
const TAP_HEAD = /^(\s*)(not )?ok\b\s*(\d+)?\s*(?:-\s*)?/i;
const TAP_DIRECTIVE = /#\s*(skip|todo)\b\s*/iy;
type TapLine = { indent: number; failed: boolean; num: string | undefined; desc: string; directive: string | undefined; reason: string | undefined };

/**
 * "[not ]ok [n] [- ]description [# SKIP|TODO reason]": the description runs
 * to the first unescaped '#' that starts a directive. In one pass: the
 * regex this replaces, /…(.*?)\s*(?:(?<!\\)#…)?$/, rescanned a run of
 * spaces from each of its positions (quadratic).
 */
function tapLine(line: string): TapLine | null {
  const h = TAP_HEAD.exec(line);
  if (!h) return null;
  const from = h[0].length;
  for (let at = line.indexOf('#', from); at >= 0; at = line.indexOf('#', at + 1)) {
    if (line[at - 1] === '\\') continue;
    TAP_DIRECTIVE.lastIndex = at;
    const d = TAP_DIRECTIVE.exec(line);
    if (d) return { indent: h[1]!.length, failed: !!h[2], num: h[3], desc: line.slice(from, at), directive: d[1], reason: line.slice(TAP_DIRECTIVE.lastIndex) };
  }
  return { indent: h[1]!.length, failed: !!h[2], num: h[3], desc: line.slice(from), directive: undefined, reason: undefined };
}

/**
 * TAP 13/14, including node:test's nested subtests ("# Subtest: name"
 * comments, indented by four per level) and its YAML diagnostics
 * (duration_ms, error). The suite of a nested test is its parents' names;
 * the top level's is `suite` (the file name, from the upload). A TODO
 * failure is not a failure: it counts as skipped.
 */
export function parseTap(body: string, suite = ''): TestResult[] {
  const out: TestResult[] = [];
  const parents: Array<{ indent: number; name: string }> = [];
  let yaml: { indent: number; lines: string[]; for: TestResult } | null = null;
  let seen = false;
  const closeYaml = () => {
    if (!yaml) return;
    const r = yaml.for;
    const text = yaml.lines.join('\n');
    // [ \t]*, not \s*: \s* crossed lines, rescanning a run of blank lines from each.
    const d = /^[ \t]*duration_ms:\s*([\d.]+)/m.exec(text);
    if (d) r.durationMs = Math.round(Number(d[1]));
    if (r.status === 'failed') {
      const lines = text.split('\n').filter(l => l.trim() && !/^\s*duration_ms:/.test(l));
      // A loop, not Math.min(...): spreading a long block overflows the stack.
      let pad = Infinity;
      for (const l of lines) pad = Math.min(pad, l.search(/\S/));
      r.message = truncate([r.message, ...lines.map(l => l.slice(pad))].filter(Boolean).join('\n'));
    }
    yaml = null;
  };
  for (const raw of body.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (yaml) {
      if (/^\s*\.\.\.\s*$/.test(line)) { closeYaml(); continue; }
      if (line.trim() === '' || line.search(/\S/) >= yaml.indent) { yaml.lines.push(line); continue; }
      closeYaml();
    }
    if (/^\s*---\s*$/.test(line) && out.length) {
      yaml = { indent: line.search(/\S/), lines: [], for: out[out.length - 1]! };
      continue;
    }
    const sub = /^(\s*)# Subtest: (.*)$/.exec(line);
    if (sub) {
      const indent = sub[1]!.length;
      while (parents.length && parents[parents.length - 1]!.indent >= indent) parents.pop();
      parents.push({ indent, name: sub[2]!.trim() });
      continue;
    }
    const m = tapLine(line.length > TAP_LINE_MAX ? line.slice(0, TAP_LINE_MAX) : line);
    if (!m) { if (/^(TAP version|1\.\.\d)/.test(line.trim())) seen = true; continue; }
    seen = true;
    const indent = m.indent;
    while (parents.length && parents[parents.length - 1]!.indent > indent) parents.pop();
    if (parents.length && parents[parents.length - 1]!.indent === indent) parents.pop();
    const directive = m.directive?.toLowerCase();
    const failed = m.failed;
    const status: TestStatus = directive === 'skip' || (failed && directive === 'todo') ? 'skipped' : failed ? 'failed' : 'passed';
    out.push({
      suite: parents.length ? parents.map(p => p.name).join(' > ') : suite,
      name: m.desc.trim() || `test ${m.num ?? out.length + 1}`,
      file: null, status, durationMs: null,
      message: status === 'skipped' ? truncate(m.reason) : null,
      retries: 0, flaky: false,
    });
  }
  closeYaml();
  if (!seen) throw new ParseError('no TAP test lines');
  return out;
}
