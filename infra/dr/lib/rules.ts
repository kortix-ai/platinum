// Rules: which source keys the DR copy mirrors, and how.
//
//   immutable  copy when missing from the DR target; never overwrite. Subject
//              to the age gate (--min-age): an object first observed younger
//              than that is deferred to a later run.
//   mutable    copy when missing or when size/ETag differ (overwrites the DR
//              copy; the DR bucket's versioning keeps the older versions).
//              No age gate.
//   exclude    never copied; target-only keys under it are only counted.
//
// The rules file is an ORDERED list; the first rule that matches a key wins,
// and the last rule must be the catch-all "" so every key has a class.
//
// Pattern syntax (matched against the full source key):
//   "{P}"      the source prefix (PT_S3_PREFIX, e.g. "prod"); "{P}/x/" becomes
//              "x/" when the prefix is empty
//   "a/b/"     a directory: every key under a/b/
//   "a/b"      one exact key
//   "*"        exactly one non-empty path segment (never '/'); no "**", so a
//              rule can never reach into an unrelated subtree such as a
//              customer's own folder that happens to be named "trash"
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export type RuleClass = 'immutable' | 'mutable' | 'exclude';
export type RuleSpec = { id: string; match: string; class: RuleClass; why: string; cite?: string[]; storageClass?: string };
export type RulesFile = { version: 1; description?: string; rules: RuleSpec[] };
export type Rule = RuleSpec & { pattern: string; segs: string[]; dir: boolean; re: RegExp; index: number };

const CLASSES = new Set<RuleClass>(['immutable', 'mutable', 'exclude']);
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function compileRules(spec: RulesFile, sourcePrefix: string): Rule[] {
  if (!spec || spec.version !== 1 || !Array.isArray(spec.rules)) throw new Error('rules: expected {"version": 1, "rules": [...]}');
  const P = sourcePrefix.replace(/^\/+|\/+$/g, '');
  const ids = new Set<string>();
  const out: Rule[] = spec.rules.map((r, index) => {
    if (!r || typeof r.id !== 'string' || !/^[a-z0-9][a-z0-9._-]*$/.test(r.id)) throw new Error(`rules[${index}]: id must match [a-z0-9][a-z0-9._-]*`);
    if (ids.has(r.id)) throw new Error(`rules[${index}]: duplicate id ${r.id}`);
    ids.add(r.id);
    if (!CLASSES.has(r.class)) throw new Error(`rules[${index}] ${r.id}: class must be immutable|mutable|exclude`);
    if (typeof r.match !== 'string') throw new Error(`rules[${index}] ${r.id}: match must be a string`);
    if (typeof r.why !== 'string' || !r.why.trim()) throw new Error(`rules[${index}] ${r.id}: why is required`);
    if (r.storageClass !== undefined && !/^[A-Z_]+$/.test(r.storageClass)) throw new Error(`rules[${index}] ${r.id}: storageClass must be an S3 class name`);
    let pattern = r.match;
    if (pattern.includes('{P}')) {
      if (!pattern.startsWith('{P}/') && pattern !== '{P}') throw new Error(`rules[${index}] ${r.id}: {P} may only start a pattern`);
      pattern = P ? pattern.replace('{P}', P) : pattern.replace(/^\{P\}\/?/, '');
    }
    if (pattern.startsWith('/')) throw new Error(`rules[${index}] ${r.id}: patterns are bucket-relative, no leading '/'`);
    if (pattern.includes('//')) throw new Error(`rules[${index}] ${r.id}: empty segment in ${pattern}`);
    if (/[{}]/.test(pattern)) throw new Error(`rules[${index}] ${r.id}: unknown placeholder in ${r.match}`);
    const dir = pattern === '' || pattern.endsWith('/');
    const segs = pattern === '' ? [] : (dir ? pattern.slice(0, -1) : pattern).split('/');
    for (const s of segs) {
      if (s.includes('*') && s !== '*') throw new Error(`rules[${index}] ${r.id}: '*' must be a whole segment (${pattern})`);
    }
    const body = segs.map((s) => (s === '*' ? '[^/]+' : escRe(s))).join('/');
    const re = pattern === '' ? /^/ : new RegExp(dir ? `^${body}/` : `^${body}$`);
    return { ...r, pattern, segs, dir, re, index };
  });
  const last = out.at(-1);
  if (!last || last.pattern !== '' ) throw new Error('rules: the last rule must be the catch-all (match "")');
  return out;
}

export function loadRules(path: string, sourcePrefix: string) {
  const text = readFileSync(path, 'utf8');
  const spec = JSON.parse(text) as RulesFile;
  const rules = compileRules(spec, sourcePrefix);
  return { rules, effective: effectiveRules(rules), sha256: rulesHash(rules) };
}

export const effectiveRules = (rules: Rule[]) => rules.map((r) => ({ id: r.id, match: r.pattern, class: r.class, ...(r.storageClass ? { storageClass: r.storageClass } : {}) }));

/** Identifies the effective rule set (after {P}): two runs with the same hash classified keys identically. */
export const rulesHash = (rules: Rule[]) => createHash('sha256').update(JSON.stringify(effectiveRules(rules))).digest('hex');

/** The first rule matching key (the catch-all guarantees one). */
export function classify(rules: Rule[], key: string): Rule {
  for (const r of rules) if (r.re.test(key)) return r;
  return rules.at(-1)!;
}

const segMatch = (t: string, s: string) => (t === '*' ? s.length > 0 : t === s);

/**
 * The rule every key under `prefix` (a listing prefix ending in '/', or '')
 * gets, or null when keys under it may get different rules. Used to skip
 * excluded subtrees without listing them and to order shards.
 */
export function classifyPrefix(rules: Rule[], prefix: string): Rule | null {
  if (prefix !== '' && !prefix.endsWith('/')) throw new Error(`classifyPrefix: '${prefix}' does not end in '/'`);
  const p = prefix === '' ? [] : prefix.slice(0, -1).split('/');
  const m = p.length;
  for (const r of rules) {
    const k = r.segs.length;
    if (r.dir) {
      if (k <= m) {
        let covers = true;
        for (let i = 0; i < k; i++) if (!segMatch(r.segs[i]!, p[i]!)) { covers = false; break; }
        if (covers) return r;
        continue; // disjoint
      }
      let maybe = true;
      for (let i = 0; i < m; i++) if (!segMatch(r.segs[i]!, p[i]!)) { maybe = false; break; }
      if (maybe) return null; // matches some keys under prefix, maybe not all
      continue;
    }
    // An exact-key rule: keys under prefix have at least m+1 segments.
    if (k <= m) continue;
    let maybe = true;
    for (let i = 0; i < m; i++) if (!segMatch(r.segs[i]!, p[i]!)) { maybe = false; break; }
    if (maybe) return null;
  }
  return rules.at(-1)!;
}
