import { describe, expect, test } from 'bun:test';
import { ConfigError, helperDownloadUrl, loadSettings, parseCaches, parseDuration, parseSize } from '../src/settings.ts';
import { parseSse, pinnableOrigin } from '../src/api.ts';
import { parseEnvFile } from '../src/main.ts';

const base = {
  PLATINUM_API_KEY: 'pt_k',
  CUSTOM_ENV_CI_JOB_ID: '99',
  CUSTOM_ENV_CI_SERVER_HOST: 'gitlab.example.com',
  CUSTOM_ENV_CI_RUNNER_ID: '5',
  CUSTOM_ENV_CI_PROJECT_PATH_SLUG: 'grp-app',
};

describe('settings', () => {
  test('defaults', () => {
    const s = loadSettings(base);
    expect(s.apiUrl).toBe('https://api.platinum.dev');
    expect(s.size).toBe('2vcpu');
    expect(s.image).toBe('ubuntu-2404');
    expect(s.caches).toEqual([]);
    expect(s.ttlSeconds).toBe(3600);
    expect(s.promote).toBe('always');
    expect(s.jobKey).toBe('gitlab.example.com-5-99');
    expect(s.helperUrl).toBe('https://gitlab-runner-downloads.s3.amazonaws.com/latest/binaries/gitlab-runner-linux-amd64');
  });

  test('the job picks size, image, caches and ttl; the executor sets the ceiling', () => {
    const s = loadSettings({
      ...base, PLATINUM_MAX_SIZE: '8vcpu',
      CUSTOM_ENV_PLATINUM_RUNNER_SIZE: '8', CUSTOM_ENV_PLATINUM_RUNNER_IMAGE: 'ubuntu-2204',
      CUSTOM_ENV_PLATINUM_RUNNER_CACHES: '{project}-npm:/ci-cache/npm:20, docker:/opt/docker-cache',
      CUSTOM_ENV_PLATINUM_RUNNER_TTL: '2h',
    });
    expect(s.size).toBe('8vcpu');
    expect(s.image).toBe('ubuntu-2204');
    expect(s.caches).toEqual([{ tag: 'grp-app-npm', path: '/ci-cache/npm', size_gb: 20 }, { tag: 'docker', path: '/opt/docker-cache' }]);
    expect(s.ttlSeconds).toBe(7200);
    expect(() => loadSettings({ ...base, PLATINUM_MAX_SIZE: '4vcpu', CUSTOM_ENV_PLATINUM_RUNNER_SIZE: '16vcpu' })).toThrow(/ceiling/);
  });

  test("a job's cache list replaces the executor's; 'none' turns caches off", () => {
    const ex = { ...base, PLATINUM_RUNNER_CACHES: 'a:/a' };
    expect(loadSettings(ex).caches).toEqual([{ tag: 'a', path: '/a' }]);
    expect(loadSettings({ ...ex, CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'b:/b' }).caches).toEqual([{ tag: 'b', path: '/b' }]);
    expect(loadSettings({ ...ex, CUSTOM_ENV_PLATINUM_RUNNER_CACHES: 'none' }).caches).toEqual([]);
  });

  test('ttl follows the GitLab job timeout, clamped to 60..86400', () => {
    expect(loadSettings({ ...base, CUSTOM_ENV_CI_JOB_TIMEOUT: '1800' }).ttlSeconds).toBe(1800 + 900);
    expect(loadSettings({ ...base, CUSTOM_ENV_CI_JOB_TIMEOUT: '172800' }).ttlSeconds).toBe(86400);
    expect(loadSettings({ ...base, PLATINUM_RUNNER_TTL: '10' }).ttlSeconds).toBe(60);
  });

  test('a job cannot redirect the API or supply the key', () => {
    const s = loadSettings({ ...base, CUSTOM_ENV_PLATINUM_API_URL: 'https://evil.example', CUSTOM_ENV_PLATINUM_API_KEY: 'x' });
    expect(s.apiUrl).toBe('https://api.platinum.dev');
    expect(s.apiKey).toBe('pt_k');
  });

  test('credentials: a key, or the job OIDC token, or an error', () => {
    const { PLATINUM_API_KEY: _, ...noKey } = base;
    expect(() => loadSettings(noKey)).toThrow(ConfigError);
    const s = loadSettings({ ...noKey, CUSTOM_ENV_PLATINUM_ID_TOKEN: 'jwt1', CUSTOM_ENV_CI_JOB_JWT_V2: 'jwt2' });
    expect(s.idToken).toBe('jwt1');
    expect(s.idTokenSource).toBe('PLATINUM_ID_TOKEN');
    expect(loadSettings({ ...noKey, CUSTOM_ENV_CI_JOB_JWT_V2: 'jwt2' }).idToken).toBe('jwt2');
    expect(loadSettings({ ...noKey, PLATINUM_ID_TOKEN_VAR: 'MY_TOK', CUSTOM_ENV_MY_TOK: 'j3' }).idToken).toBe('j3');
    expect(loadSettings({ ...base, PLATINUM_OIDC: '0', CUSTOM_ENV_CI_JOB_JWT_V2: 'jwt2' }).idToken).toBeNull();
  });

  test('parsers reject bad input', () => {
    expect(parseSize('4', 'x')).toBe('4vcpu');
    expect(() => parseSize('3vcpu', 'x')).toThrow(ConfigError);
    expect(parseDuration('90m', 'x')).toBe(5400);
    expect(() => parseDuration('soon', 'x')).toThrow(ConfigError);
    expect(() => parseCaches('bad tag:/x', 'x', 'p')).toThrow(/tag/);
    expect(() => parseCaches('a:relative', 'x', 'p')).toThrow(/absolute/);
    expect(() => parseCaches('a:/x/../etc', 'x', 'p')).toThrow(/absolute/);
    expect(() => parseCaches('a:/x,a:/y', 'x', 'p')).toThrow(/twice/);
    // The API refuses a tag over 63 characters, so the executor does too (a long {project} slug).
    expect(() => parseCaches(`npm-{project}:/c`, 'x', 'p'.repeat(60))).toThrow(/1-63/);
    expect(parseCaches(`n-{project}:/c`, 'x', 'p'.repeat(61))[0]!.tag).toHaveLength(63);
    expect(() => parseCaches('a:/x:0', 'x', 'p')).toThrow(/range/);
    // The API mounts no volume under the system dirs (vol/paths.ts): refused here first.
    expect(() => parseCaches('a:/root/.npm', 'x', 'p')).toThrow(/under \/root/);
    expect(() => parseCaches('a:/var/lib/docker', 'x', 'p')).toThrow(/under \/var/);
    expect(parseCaches('a:/variable/x', 'x', 'p')).toEqual([{ tag: 'a', path: '/variable/x' }]);
    expect(() => loadSettings({ ...base, PLATINUM_CACHE_PROMOTE: 'sometimes' })).toThrow(ConfigError);
    expect(() => loadSettings({ ...base, CUSTOM_ENV_CI_JOB_ID: '' })).toThrow(/CI_JOB_ID/);
  });

  test('helper URL matches the runner version', () => {
    expect(helperDownloadUrl('17.5.1', 'arm64')).toBe('https://gitlab-runner-downloads.s3.amazonaws.com/v17.5.1/binaries/gitlab-runner-linux-arm64');
    expect(loadSettings({ ...base, CUSTOM_ENV_CI_RUNNER_VERSION: '17.5.1' }).helperUrl).toContain('/v17.5.1/');
    expect(loadSettings({ ...base, PLATINUM_GITLAB_HELPER_URL: 'none' }).helperUrl).toBeNull();
  });
});

describe('env file', () => {
  test('parses KEY=VALUE and refuses job variables', () => {
    expect(parseEnvFile('# c\nexport A=1\nB = "two words"\n\nC=\'x\'\n', 'f')).toEqual({ A: '1', B: 'two words', C: 'x' });
    expect(() => parseEnvFile('CUSTOM_ENV_CI_JOB_ID=1', 'f')).toThrow(ConfigError);
    expect(() => parseEnvFile('not a line', 'f')).toThrow(/KEY=VALUE/);
  });
});

describe('sse', () => {
  const streamOf = (...parts: string[]) => new ReadableStream<Uint8Array>({
    start(c) { for (const p of parts) c.enqueue(new TextEncoder().encode(p)); c.close(); },
  });
  test('events, CRLF, comments, multi-line data, split chunks', async () => {
    const out = [];
    for await (const e of parseSse(streamOf(': keepalive\n\n', 'event: stdout\r\ndata: {"a"', ':1}\r\n\r\nid: 3\ndata: x\ndata: y\n\n'))) out.push(e);
    expect(out).toEqual([{ event: 'stdout', data: '{"a":1}' }, { event: 'message', data: 'x\ny', id: '3' }]);
  });
  test('a torn final frame is dropped', async () => {
    const out = [];
    for await (const e of parseSse(streamOf('event: exit\ndata: {}\n\nevent: stdout\ndata: {"tr'))) out.push(e);
    expect(out).toEqual([{ event: 'exit', data: '{}' }]);
  });
});

describe('pinnableOrigin', () => {
  test('follows a sibling region, never another domain or a downgrade', () => {
    expect(pinnableOrigin('https://api.platinum.dev', 'https://us-east.platinum.dev')).toBe('https://us-east.platinum.dev');
    expect(pinnableOrigin('https://api.platinum.dev', 'https://evil.example')).toBeNull();
    expect(pinnableOrigin('https://api.platinum.dev', 'http://us-east.platinum.dev')).toBeNull();
    expect(pinnableOrigin('https://api.platinum.dev', 'https://u:p@api.platinum.dev')).toBeNull();
    expect(pinnableOrigin('http://127.0.0.1:3002', 'http://localhost:3002')).toBe('http://localhost:3002');
    expect(pinnableOrigin('http://100.1.2.3:3002', 'http://100.1.2.4:3002')).toBeNull();
  });
});
