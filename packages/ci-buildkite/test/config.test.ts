import { describe, expect, test } from 'bun:test';
import { ConfigError, loadConfig, parseCache, parseDuration, resolveCaches } from '../src/config.ts';

const base = { PLATINUM_API_KEY: 'pt-key', BUILDKITE_AGENT_TOKEN: 'agent-tok' };

describe('config', () => {
  test('defaults to metrics mode without a REST token', () => {
    const c = loadConfig([], base);
    expect(c.mode).toBe('metrics');
    expect(c.queue).toBe('platinum');
    expect(c.size).toBe('4vcpu');
    expect(c.image).toBe('ubuntu-2404');
    expect(c.ttlSeconds).toBe(3600);
    expect(c.maxRunners).toBe(4);
    expect(c.platinumUrl).toBe('https://api.platinum.dev');
    expect(c.drainOnExit).toBe(true);
  });

  test('acquire mode when the REST token and org are set', () => {
    const c = loadConfig([], { ...base, BUILDKITE_API_TOKEN: 'api-tok', BUILDKITE_ORG: 'acme' });
    expect(c.mode).toBe('acquire');
    expect(() => loadConfig(['--mode', 'acquire'], base)).toThrow(ConfigError);
  });

  test('flags win over env; list flags repeat', () => {
    const c = loadConfig([
      '--size', '8vcpu', '--cache', 'npm:/cache/npm:20', '--cache=docker-{queue}:/cache/docker',
      '--tag', 'os=linux', '--agent-env', 'BUILDKITE_GIT_MIRRORS_PATH=/cache/git', '--ttl', '90m', '--once',
    ], { ...base, PT_BK_SIZE: '2vcpu', PT_BK_CACHES: 'ignored:/x' });
    expect(c.size).toBe('8vcpu');
    expect(c.caches).toEqual([{ tag: 'npm', path: '/cache/npm', size_gb: 20 }, { tag: 'docker-{queue}', path: '/cache/docker' }]);
    expect(c.agentTags).toEqual(['os=linux']);
    expect(c.agentEnv).toEqual({ BUILDKITE_GIT_MIRRORS_PATH: '/cache/git' });
    expect(c.ttlSeconds).toBe(5400);
    expect(c.once).toBe(true);
  });

  test('env caches are comma separated', () => {
    const c = loadConfig([], { ...base, PT_BK_CACHES: 'a:/a, b:/b:5' });
    expect(c.caches.map((x) => x.tag)).toEqual(['a', 'b']);
  });

  test('rejects bad input', () => {
    const bad: Array<[string[], Record<string, string>]> = [
      [[], { BUILDKITE_AGENT_TOKEN: 'x' }],
      [[], { PLATINUM_API_KEY: 'x' }],
      [['--size', '3vcpu'], base],
      [['--image', 'debian'], base],
      [['--ttl', '30s'], base],
      [['--ttl', '25h'], base],
      [['--cache', 'a:/x', '--cache', 'b:/x'], base],
      [['--cache', '{pipeline}:/x'], base], // metrics mode cannot know the pipeline
      [['--tag', 'queue=other'], base],
      [['--agent-env', 'BUILDKITE_AGENT_TOKEN=x'], base],
      [['--max-runners', '0'], base],
      [['--bogus'], base],
    ];
    for (const [argv, env] of bad) expect(() => loadConfig(argv, env)).toThrow(ConfigError);
  });

  test('parseCache and parseDuration', () => {
    expect(parseCache('t:/p:3')).toEqual({ tag: 't', path: '/p', size_gb: 3 });
    expect(() => parseCache('t:rel')).toThrow(ConfigError);
    expect(() => parseCache('t:/')).toThrow(ConfigError);
    expect(() => parseCache('bad tag:/p')).toThrow(ConfigError);
    expect(parseDuration('2h', 'x')).toBe(7200);
    expect(parseDuration('45', 'x')).toBe(45);
    expect(() => parseDuration('1w', 'x')).toThrow(ConfigError);
  });

  // REVIEW #4024 (cache trust): the cache list is the operator's, and every
  // tag the scaler sends must be one the API accepts (runners/apiCaches.ts
  // CACHE_TAG_RE) at a path the API mounts (vol/paths.ts validateGuestMountPath).
  test('cache paths the API refuses are refused at startup', () => {
    for (const p of ['/var/cache/deps', '/var', '/root/.npm', '/usr/local/x', '/etc/x', '/cache/', '/cache//x', '/cache/../etc', '/c ache']) {
      expect(() => parseCache(`t:${p}`)).toThrow(ConfigError);
    }
    expect(parseCache('t:/cache/deps').path).toBe('/cache/deps');
    expect(parseCache('t:/variable').path).toBe('/variable');
  });

  test('cache tags the API refuses are refused at startup', () => {
    for (const t of ['-lead', '.lead', 'x'.repeat(64), '{bogus}-x', 'a{pipeline']) {
      expect(() => parseCache(`${t}:/cache/x`)).toThrow(ConfigError);
    }
    expect(parseCache(`${'x'.repeat(63)}:/cache/x`).tag).toBe('x'.repeat(63));
    expect(parseCache('{pipeline}-deps:/cache/x').tag).toBe('{pipeline}-deps');
  });

  test('at most 8 caches (the API limit per runner)', () => {
    const nine = Array.from({ length: 9 }, (_, i) => `c${i}:/cache/c${i}`).join(',');
    expect(() => loadConfig([], { ...base, PT_BK_CACHES: nine })).toThrow(ConfigError);
  });

  test('cache promotion policy: protected by default, always|never, protected branch globs', () => {
    expect(loadConfig([], base).cachePromote).toBe('protected');
    expect(loadConfig([], base).protectedBranches).toEqual([]);
    const c = loadConfig(['--cache-promote', 'always', '--protected-branch', 'release/*', '--protected-branch', 'main'], base);
    expect(c.cachePromote).toBe('always');
    expect(c.protectedBranches).toEqual(['release/*', 'main']);
    expect(loadConfig([], { ...base, PT_BK_CACHE_PROMOTE: 'never', PT_BK_PROTECTED_BRANCHES: 'main,stable' }))
      .toMatchObject({ cachePromote: 'never', protectedBranches: ['main', 'stable'] });
    expect(() => loadConfig(['--cache-promote', 'sometimes'], base)).toThrow(ConfigError);
    expect(loadConfig([], base).protectedSources).toEqual(['webhook', 'schedule', 'ui', 'api']);
    expect(loadConfig([], { ...base, PT_BK_PROTECTED_SOURCES: 'webhook,trigger_job' }).protectedSources).toEqual(['webhook', 'trigger_job']);
    expect(() => loadConfig(['--protected-source', 'carrier-pigeon'], base)).toThrow(ConfigError);
  });

  test('a resolved tag is always one the API accepts, and distinct pipelines never share one', () => {
    const API_TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
    const long = 'p'.repeat(70);
    const [a] = resolveCaches([{ tag: '{pipeline}-deps', path: '/c' }], { queue: 'q', pipeline: `${long}-one` });
    const [b] = resolveCaches([{ tag: '{pipeline}-deps', path: '/c' }], { queue: 'q', pipeline: `${long}-two` });
    expect(a!.tag).toMatch(API_TAG);
    expect(b!.tag).toMatch(API_TAG);
    expect(a!.tag).not.toBe(b!.tag);
    // A slug that sanitizes to a leading separator still gives a valid tag.
    const [c] = resolveCaches([{ tag: '{pipeline}', path: '/c' }], { queue: 'q', pipeline: '-x' });
    expect(c!.tag).toMatch(API_TAG);
    // Short tags are unchanged.
    expect(resolveCaches([{ tag: 'deps-{queue}', path: '/c' }], { queue: 'q' })[0]!.tag).toBe('deps-q');
  });

  test('resolveCaches fills placeholders and sanitizes', () => {
    expect(resolveCaches([{ tag: '{pipeline}-{queue}', path: '/c' }], { queue: 'q', pipeline: 'my/pipe' }))
      .toEqual([{ tag: 'my-pipe-q', path: '/c' }]);
  });
});
