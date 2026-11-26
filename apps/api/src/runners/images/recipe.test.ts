import { describe, expect, test } from 'bun:test';
import { specSteps } from '../../api/templateSpecSteps';
import { IMAGES } from '../labels';
import { cacheCaPem, CACHE_CA_PATH, mirrorConfig, needsInternalCa, runnerChoice } from './options';
import { IMAGE_JSON, RELEASE_REDIRECT_NODE, recipe, RUN_JOB, runnerTemplateName, TEMPLATE_NAME_MAX } from './recipe';
import { NODE_SHA256, PINNED } from './versions';

test('every image has a spec the from-spec route accepts, under a name it accepts', () => {
  for (const image of Object.keys(IMAGES)) {
    const r = recipe(image);
    const runner = runnerChoice({}, r.arch);
    expect(r.name).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
    expect(r.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
    expect(r.name).toStartWith(`platinum-runner-${image}-falcondev-${runner.version}-`);
    expect(r.spec.global).toBe(true);
    const parsed = specSteps.safeParse(r.spec.steps);
    expect(parsed.success ? '' : JSON.stringify(parsed.error.issues).slice(0, 400)).toBe('');
    expect(r.files.some((f) => f.path === RUN_JOB && f.mode === '0755')).toBe(true);
    expect(r.spec.steps.some((s) => s.op === 'kernel_modules')).toBe(true);
    // The runner build that honours a custom results URL, checked against its pinned hash.
    expect(JSON.stringify(r.spec)).toContain(runner.sha256);
    expect(JSON.stringify(r.spec)).toContain('falcondev-oss/github-actions-runner');
  }
  expect(() => recipe('2004')).toThrow(/unknown runner image/);
});

test('the name follows the spec: same spec, same name; each image its own; overrides and stamps are names of their own', () => {
  const names = Object.keys(IMAGES).map(runnerTemplateName);
  expect(new Set(names).size).toBe(names.length);
  expect(runnerTemplateName('2404')).toBe(recipe('2404').name);
  const up = recipe('2404', { env: { PT_RUNNER_FLAVOR: 'upstream' } });
  expect(up.name).toMatch(/^platinum-runner-2404-2\.338\.0-/);
  expect(up.name).not.toBe(recipe('2404').name);
  const stamped = recipe('2404', { stamp: '2026.11.23' });
  expect(stamped.name).not.toBe(recipe('2404').name);
  expect(JSON.stringify(stamped.spec.steps)).toContain("ImageVersion=2026.11.23");
  expect(() => recipe('2404', { stamp: 'a b' })).toThrow(/bad stamp/);
});

describe('runner choice', () => {
  test('the falcondev build by default, both flavours pinned; overrides checked', () => {
    expect(runnerChoice({})).toMatchObject({
      flavor: 'falcondev', version: '2.338.0',
      sha256: '6e7b24b3fffd1ce377f7d2f83a36db4d13fb465ce8da2af88c914d8368312822',
      url: 'https://github.com/falcondev-oss/github-actions-runner/releases/download/v2.338.0/actions-runner-linux-x64-2.338.0.tar.gz',
    });
    expect(runnerChoice({ PT_RUNNER_FLAVOR: 'upstream' })).toMatchObject({
      flavor: 'upstream', version: '2.338.0',
      sha256: 'af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32',
      url: 'https://github.com/actions/runner/releases/download/v2.338.0/actions-runner-linux-x64-2.338.0.tar.gz',
    });
    expect(runnerChoice({}, 'arm64').sha256).toBe('9d42f78d791a67db10e5738b117404ec536492903df4b588f8d89caf79d6e4f6');
    // An unpinned version needs an explicit hash; a custom URL never inherits the default's.
    expect(() => runnerChoice({ PT_RUNNER_VERSION: '9.9.9' })).toThrow(/PT_RUNNER_SHA256/);
    expect(() => runnerChoice({ PT_RUNNER_URL: 'https://example.com/r.tgz' })).toThrow(/PT_RUNNER_SHA256/);
    const sha = 'a'.repeat(64);
    expect(runnerChoice({ PT_RUNNER_URL: 'https://example.com/r.tgz', PT_RUNNER_SHA256: sha }).sha256).toBe(sha);
    expect(() => runnerChoice({ PT_RUNNER_URL: "https://x/'; rm -rf /", PT_RUNNER_SHA256: sha })).toThrow(/https URL/);
    expect(() => runnerChoice({ PT_RUNNER_FLAVOR: 'nope' })).toThrow(/FLAVOR/);
  });
});

test('the bench check builds the 24.04 image from this recipe, not a stale copy', async () => {
  // verify/giga/checks_runners.py (runners.image_boots) cannot import TypeScript, so it builds
  // from a JSON copy of the spec when its target has no runner image. Regenerate with
  //   bun apps/api/scripts/runner-images.ts --dry-run 2404 > verify/giga/runner_image_2404.json
  const copy = await Bun.file(new URL('../../../../../verify/giga/runner_image_2404.json', import.meta.url)).json();
  expect(copy).toEqual(JSON.parse(JSON.stringify(recipe('2404').spec)));
});

describe('the caches beside actions/cache', () => {
  test('the image carries each cache script and preload, and builds the static Node wrapper', () => {
    const r = recipe('2404');
    const paths = new Map(r.files.map((f) => [f.path, f.mode]));
    for (const p of ['/opt/ci/run-job.git.sh', '/opt/ci/run-job.actions.sh', '/opt/ci/run-job.eslint.sh', '/opt/ci/eslint-cache.cjs', '/opt/ci/release-redirect.cjs', '/opt/ci/release-redirect-node.c']) {
      expect(paths.get(p)).toBe('0644');
    }
    expect(JSON.stringify(r.spec.steps)).toContain(`cc -O2 -static -o ${RELEASE_REDIRECT_NODE} /opt/ci/release-redirect-node.c`);
    // No mirror unless the build asks for one.
    expect(JSON.stringify(r.spec.steps)).not.toContain('daemon.mirror.json');
  });

  test('a Docker Hub mirror: daemon.json and BuildKit\'s config, its own template name; an internal name needs the CA', () => {
    const plain = recipe('2404');
    const m = recipe('2404', { env: { PT_DOCKER_MIRROR: 'https://mirror.example.com' } });
    expect(m.name).not.toBe(plain.name);
    const copies = m.spec.steps.filter((s) => s.op === 'copy').map((s) => s as { dst: string; content_b64: string });
    const daemon = copies.find((s) => s.dst === '/opt/ci/daemon.mirror.json')!;
    expect(JSON.parse(Buffer.from(daemon.content_b64, 'base64').toString())).toEqual({ 'registry-mirrors': ['https://mirror.example.com'], 'max-concurrent-downloads': 10 });
    const toml = Buffer.from(copies.find((s) => s.dst === '/home/runner/.docker/buildx/buildkitd.default.toml')!.content_b64, 'base64').toString();
    expect(toml).toContain('mirrors = ["mirror.example.com"]');
    expect(() => recipe('2404', { env: { PT_DOCKER_MIRROR: 'https://10.0.0.5:5000' } })).toThrow(/needs the cache CA/);
    expect(() => recipe('2404', { env: { PT_DOCKER_MIRROR: 'ftp://x' } })).toThrow(/http\(s\)/);
  });

  test('mirrorConfig: plain http is an insecure registry and an http BuildKit host; with the CA, BuildKit is pointed at it', () => {
    const http = mirrorConfig('http://10.0.0.5:5000');
    expect(JSON.parse(http.daemonJson)).toMatchObject({ 'registry-mirrors': ['http://10.0.0.5:5000'], 'insecure-registries': ['10.0.0.5:5000'] });
    expect(http.buildkitToml).toContain('[registry."10.0.0.5:5000"]\n  http = true\n');
    expect(mirrorConfig('https://m.cache.internal', true).buildkitToml).toContain(`ca = ["${CACHE_CA_PATH}"]`);
    expect(needsInternalCa('https://m.cache.internal')).toBe(true);
    expect(needsInternalCa('https://mirror.example.com')).toBe(false);
    expect(needsInternalCa('http://10.0.0.5')).toBe(false);
  });

  test('the cache CA: a PEM certificate, never a private key', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    expect(cacheCaPem({ PT_CACHE_CA: pem.replaceAll('\n', '\\n') })).toBe(`${pem}\n`);
    expect(cacheCaPem({})).toBeNull();
    expect(() => cacheCaPem({ PT_CACHE_CA: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----' })).toThrow(/not a PEM certificate/);
    const withCa = recipe('2404', { env: { PT_DOCKER_MIRROR: 'https://m.cache.internal', PT_CACHE_CA: pem } });
    expect(JSON.stringify(withCa.spec.steps)).toContain(`"dst":"${CACHE_CA_PATH}"`);
    expect(JSON.stringify(withCa.spec.steps)).toContain('update-ca-certificates');
  });
});

describe('refreshed versions (the rebuild pipeline)', () => {
  const imageJson = (r: ReturnType<typeof recipe>) => JSON.parse(String(r.files.find((f) => f.path === IMAGE_JSON)!.body));

  test('the pins, passed or not, are the same spec: the name the controller already boots does not move', () => {
    for (const image of ['2404', '2204']) {
      expect(recipe(image, { versions: PINNED }).name).toBe(recipe(image).name);
      expect(JSON.stringify(recipe(image, { versions: { ...PINNED } }).spec)).toBe(JSON.stringify(recipe(image).spec));
    }
  });

  test('a refreshed tool is a template of its own, checked against its vendor\'s checksums', () => {
    const v = { ...PINNED, node: '22.99.0', bun: '1.9.9', nodeCache: ['26.0.0'], goCache: ['1.27.9'] };
    const r = recipe('2404', { versions: v });
    expect(r.name).not.toBe(recipe('2404').name);
    expect(r.name).toContain('-22.99.0-');
    const steps = JSON.stringify(r.spec.steps);
    // Not the pinned hash: nodejs.org's SHASUMS256.txt for that version.
    expect(steps).toContain('https://nodejs.org/dist/v22.99.0/SHASUMS256.txt');
    expect(steps).not.toContain(NODE_SHA256.x64);
    expect(steps).toContain('bun-v1.9.9/SHASUMS256.txt');
    expect(steps).toContain('go1.27.9.linux-amd64.tar.gz');
    expect(steps).toContain('node-v26.0.0-linux-x64.tar.xz');
    // What the image says about itself, for the boot check and for debugging a job.
    const j = imageJson(r);
    expect([j.node, j.bun, j.toolchain.nodeCache, j.toolchain.goCache]).toEqual(['22.99.0', '1.9.9', ['26.0.0'], ['1.27.9']]);
  });

  test('a refreshed runner comes with its release\'s digest; an override of the runner still wins', () => {
    const sha = 'c'.repeat(64);
    const v = { ...PINNED, runner: { flavor: 'falcondev', version: '2.339.0', sha256: { x64: sha } } };
    const r = recipe('2404', { versions: v });
    expect(r.name).toStartWith('platinum-runner-2404-falcondev-2.339.0-');
    expect(r.runner).toBe('2.339.0');
    expect(JSON.stringify(r.spec.steps)).toContain(`echo '${sha}  actions-runner-linux-x64-2.339.0.tar.gz'`);
    // Another flavour's release is not this build's.
    expect(recipe('2404', { versions: { ...v, runner: { ...v.runner, flavor: 'upstream' } } }).name).toBe(recipe('2404').name);
    // The build's own runner pin wins over a refresh.
    expect(recipe('2404', { versions: v, env: { PT_RUNNER_VERSION: '2.338.0' } }).name).toBe(recipe('2404').name);
    // No digest for the architecture: refused, never an unverified download.
    expect(() => recipe('2404', { versions: { ...v, runner: { ...v.runner, sha256: {} } } })).toThrow(/no sha256/);
  });
});
