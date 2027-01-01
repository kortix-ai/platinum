import { describe, expect, it } from 'bun:test';
import { ENV_UNSET_MAX, EnvKeyError, envArgv, envUnsetKeys, nextEnvUnset } from './sandboxEnvExec';

describe('a PATCH /env removal reaches the next command', () => {
  it('the next command unsets a removed key before applying the stored env (env.patch_merges_and_reaches_new_exec)', () => {
    const env = { KEEP: 'k', CHG: 'new', NEW: 'n' };
    const unset = envUnsetKeys({ envUnset: ['DROP'] }, env);
    expect(envArgv(env, unset)).toEqual(['env', '-u', 'DROP', '--', 'KEEP=k', 'CHG=new', 'NEW=n']);
  });

  it('a key that was set again is not unset', () => {
    expect(envUnsetKeys({ envUnset: ['A', 'B'] }, { A: '1' })).toEqual(['B']);
  });

  it('nothing to change is no prefix at all; only removals is still a prefix', () => {
    expect(envArgv({}, [])).toEqual([]);
    expect(envArgv({}, ['GONE'])).toEqual(['env', '-u', 'GONE', '--']);
  });

  it('a value starting with - stays positional, and a bad key is refused', () => {
    expect(envArgv({ N: '-x' }, [])).toEqual(['env', '--', 'N=-x']);
    expect(() => envArgv({ 'BAD KEY': 'v' }, [])).toThrow(EnvKeyError);
  });

  it('junk in metadata never reaches argv', () => {
    expect(envUnsetKeys({ envUnset: ['OK', '-i', 'A=B', 7, null, 'OK'] })).toEqual(['OK']);
    expect(envUnsetKeys({ envUnset: 'A' })).toEqual([]);
    expect(envUnsetKeys(null)).toEqual([]);
  });

  it('nextEnvUnset adds removals, drops re-sets, keeps the newest within the bound', () => {
    expect(nextEnvUnset({ envUnset: ['A'] }, { B: null, A: 'again' })).toEqual(['B']);
    expect(nextEnvUnset(undefined, { X: null, 'bad key': null })).toEqual(['X']);
    const many = Object.fromEntries(Array.from({ length: ENV_UNSET_MAX + 5 }, (_, i) => [`K${i}`, null]));
    const out = nextEnvUnset(undefined, many);
    expect(out).toHaveLength(ENV_UNSET_MAX);
    expect(out.at(-1)).toBe(`K${ENV_UNSET_MAX + 4}`);
  });
});
