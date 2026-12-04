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
      '--size', '8vcpu', '--cache', 'npm:/root/.npm:20', '--cache=docker-{queue}:/var/lib/docker',
      '--tag', 'os=linux', '--agent-env', 'BUILDKITE_GIT_MIRRORS_PATH=/cache/git', '--ttl', '90m', '--once',
    ], { ...base, PT_BK_SIZE: '2vcpu', PT_BK_CACHES: 'ignored:/x' });
    expect(c.size).toBe('8vcpu');
    expect(c.caches).toEqual([{ tag: 'npm', path: '/root/.npm', size_gb: 20 }, { tag: 'docker-{queue}', path: '/var/lib/docker' }]);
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

  test('resolveCaches fills placeholders and sanitizes', () => {
    expect(resolveCaches([{ tag: '{pipeline}-{queue}', path: '/c' }], { queue: 'q', pipeline: 'my/pipe' }))
      .toEqual([{ tag: 'my-pipe-q', path: '/c' }]);
  });
});
