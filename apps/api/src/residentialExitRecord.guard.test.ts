// THE MERGE RULE OF #4034 AND #4052, enforced (residentialGrants.ts profileSessionKeyFor says it).
//
// #4034 keeps a record per (org, profile, country) of the exit session a profile's browsers start
// on, and moves it forward when an exit is outside the country (browsers/exitSession.ts:
// profileExitStateKey, profileExitState, profileExitSession, recordProfileExitSession,
// recordProfileExitUnverified). #4052 lets a browser target a state, city, ASN or the mobile pool,
// and keys a profile's session by its whole target (profileSessionKeyFor). Merged as they are, a
// targeted browser that rotates its exit would move the record its profile's UNTARGETED browsers
// start on, and two cities of one profile would push each other's record forward. So the record
// must be per target: its key is EXIT_SESSION_STATE_PREFIX + profileSessionKeyFor(profile, target)
// (for a country alone, exactly the key #4034 writes today), and every one of those functions takes
// the target, never a bare country.
//
// The two PRs merge cleanly as text, so nothing else would notice. This guard reads every
// definition of those functions in src/ and fails while one is keyed by a country alone: whichever
// of #4034 and #4052 lands second goes red here until the rule is applied. Before #4034 there is
// nothing to read, and the rule's own check (the first test) still runs.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const RECORD_FUNCTIONS = ['profileExitStateKey', 'profileExitState', 'profileExitSession', 'recordProfileExitSession', 'recordProfileExitUnverified'] as const;

/** The parameter list of `export [async] function name(...)` in `source`, or null. */
function paramsOf(source: string, name: string): string | null {
  const m = new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  if (!m) return null;
  let depth = 1, i = m.index + m[0].length;
  const from = i;
  for (; i < source.length && depth > 0; i++) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')') depth--;
  }
  return source.slice(from, i - 1);
}

/** The body of `export function name(...) {...}` in `source`, or ''. */
function bodyOf(source: string, name: string): string {
  const m = new RegExp(`export\\s+(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  if (!m) return '';
  const open = source.indexOf('{', source.indexOf(')', m.index + m[0].length));
  let depth = 0, i = open;
  for (; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) break;
  }
  return source.slice(open, i + 1);
}

/** Why `source`'s exit-record functions are not per target: one line per problem, [] when none. */
export function exitRecordProblems(source: string, file = 'source'): string[] {
  const out: string[] = [];
  for (const fn of RECORD_FUNCTIONS) {
    const params = paramsOf(source, fn);
    if (params === null) continue;
    if (/\bcountry\s*:\s*string\b/.test(params)) out.push(`${file}: ${fn} is keyed by a bare country (${params.replace(/\s+/g, ' ').trim()}); it takes the ResidentialTarget`);
    else if (!/\btarget\s*:\s*ResidentialTarget\b/.test(params)) out.push(`${file}: ${fn} takes no target: ResidentialTarget (${params.replace(/\s+/g, ' ').trim()})`);
  }
  if (paramsOf(source, 'profileExitStateKey') !== null && !/profileSessionKeyFor\(/.test(bodyOf(source, 'profileExitStateKey'))) {
    out.push(`${file}: profileExitStateKey does not build its key with profileSessionKeyFor(profile, target)`);
  }
  return out;
}

const SRC = new URL('.', import.meta.url).pathname;
function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'test') out.push(...sources(p)); }
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

describe('the #4034 x #4052 merge rule: a profile\'s exit record is per target', () => {
  test('the rule refuses #4034\'s country-keyed record and takes the per-target one', () => {
    // #4034 as it stands (browsers/exitSession.ts at 32da7c00a), signatures only.
    const byCountry = `
export function profileExitStateKey(orgId: string, profileId: string, country: string): string {
  return EXIT_SESSION_STATE_PREFIX + residentialSessionKey('', { country: country.toLowerCase(), profile: { orgId, profileId } });
}
export async function profileExitState(orgId: string, profileId: string, country: string): Promise<{ n: number; unverified: number }> { return x; }
export async function profileExitSession(orgId: string, profileId: string, country: string): Promise<number> { return 0; }
export async function recordProfileExitSession(orgId: string, profileId: string, country: string, n: number): Promise<void> {}
export async function recordProfileExitUnverified(orgId: string, profileId: string, country: string, n: number): Promise<void> {}`;
    const problems = exitRecordProblems(byCountry);
    expect(problems).toHaveLength(6);
    expect(problems.join('\n')).toContain('recordProfileExitUnverified is keyed by a bare country');
    expect(problems.join('\n')).toContain('profileExitStateKey does not build its key with profileSessionKeyFor');
    const perTarget = `
export function profileExitStateKey(orgId: string, profileId: string, target: ResidentialTarget): string {
  return EXIT_SESSION_STATE_PREFIX + profileSessionKeyFor({ orgId, profileId }, target);
}
export async function profileExitState(orgId: string, profileId: string, target: ResidentialTarget): Promise<{ n: number; unverified: number }> { return x; }
export async function profileExitSession(orgId: string, profileId: string, target: ResidentialTarget): Promise<number> { return 0; }
export async function recordProfileExitSession(orgId: string, profileId: string, target: ResidentialTarget, n: number): Promise<void> {}
export async function recordProfileExitUnverified(orgId: string, profileId: string, target: ResidentialTarget, n: number): Promise<void> {}`;
    expect(exitRecordProblems(perTarget)).toEqual([]);
  });

  test('every exit-record function in src/ takes the target', () => {
    const problems: string[] = [];
    let defined = 0;
    for (const f of sources(SRC)) {
      const text = readFileSync(f, 'utf8');
      if (!RECORD_FUNCTIONS.some((fn) => paramsOf(text, fn) !== null)) continue;
      defined++;
      problems.push(...exitRecordProblems(text, f.slice(SRC.length)));
    }
    expect(problems).toEqual([]);
    // Before #4034 lands there is nothing to check; after, its file is read.
    expect(defined).toBeLessThanOrEqual(1);
  });
});
