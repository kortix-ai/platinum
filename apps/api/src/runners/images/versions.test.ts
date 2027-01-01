// Runners: refreshed tool versions (versions.ts latestVersions), against a
// fake of each vendor's release feed: the newest release on each pinned line
// is taken, anything off it keeps the pin with a note, the runner comes with
// its release's own digests, and an actions/runner release the fork has not
// caught up with is called out.
import { describe, expect, test } from 'bun:test';
import { goCacheVersions, latestVersions, nodeCacheVersions, PINNED, TOOLS } from './versions';

const X64 = 'a'.repeat(64), ARM = 'b'.repeat(64);
type Feeds = Record<string, unknown>;
const fake = (feeds: Feeds) => (async (url: string) => {
  const hit = Object.entries(feeds).find(([k]) => url.includes(k));
  if (!hit) return new Response('not found', { status: 404 });
  return Response.json(hit[1]);
}) as unknown as typeof fetch;

const runnerRelease = (v: string, digests = true) => ({
  tag_name: `v${v}`,
  assets: digests ? [
    { name: `actions-runner-linux-x64-${v}.tar.gz`, digest: `sha256:${X64}` },
    { name: `actions-runner-linux-arm64-${v}.tar.gz`, digest: `sha256:${ARM}` },
  ] : [],
});

const ALL: Feeds = {
  'nodejs.org/dist/index.json': [
    { version: 'v26.1.0', lts: false }, { version: 'v24.23.0', lts: 'Krypton' }, { version: 'v24.22.0', lts: 'Krypton' },
    { version: 'v22.24.0', lts: 'Jod' }, { version: 'v22.23.3', lts: 'Jod' },
  ],
  'go.dev/dl': [{ version: 'go1.27.4', stable: true }, { version: 'go1.26.11', stable: true }, { version: 'go1.25.9', stable: true }, { version: 'go1.28rc1', stable: false }],
  'repos/oven-sh/bun/': { tag_name: 'bun-v1.4.5' },
  'repos/cli/cli/': { tag_name: 'v2.80.0' },
  'repos/supabase/cli/': { tag_name: 'v3.0.0' },
  'registry.npmjs.org/playwright': { version: '1.65.1' },
  'repos/falcondev-oss/github-actions-runner/': runnerRelease('2.339.0'),
  'repos/actions/runner/': runnerRelease('2.340.0'),
};

describe('latestVersions', () => {
  test('takes the newest release on each pinned line, with the runner\'s own digests', async () => {
    const { versions: v, notes } = await latestVersions(fake(ALL));
    expect(v.node).toBe('22.24.0');
    expect(v.go).toBe('1.25.9');
    expect(v.bun).toBe('1.4.5');
    expect(v.gh).toBe('2.80.0');
    expect(v.playwright).toBe('1.65.1');
    expect(v.runner).toEqual({ flavor: 'falcondev', version: '2.339.0', sha256: { x64: X64, arm64: ARM } });
    // setup-node's lts/* and latest resolve here, and setup-go's stable/oldstable.
    expect(v.nodeCache).toEqual(['26.1.0', '24.23.0']);
    expect(v.goCache).toEqual(['1.27.4', '1.26.11']);
    // A new major (Supabase 3) is a deliberate change, not a refresh.
    expect(v.supabase).toBe(TOOLS.supabase);
    expect(notes.some((n) => n.startsWith('supabase: kept'))).toBe(true);
    // actions/runner is ahead of the fork the images install.
    expect(notes).toContain('runner: actions/runner 2.340.0 is out; the falcondev runner is at 2.339.0');
  });

  test('the upstream flavour reads actions/runner itself, and says nothing about a fork', async () => {
    const { versions: v, notes } = await latestVersions(fake(ALL), PINNED, 'upstream');
    expect(v.runner?.version).toBe('2.340.0');
    expect(notes.some((n) => n.includes('is out'))).toBe(false);
  });

  test('a vendor that does not answer keeps the pin, with a note, and fails nothing', async () => {
    const { 'registry.npmjs.org/playwright': _gone, ...rest } = ALL;
    const { versions: v, notes } = await latestVersions(fake(rest));
    expect(v.playwright).toBe(PINNED.playwright);
    expect(notes.some((n) => n.startsWith('playwright: kept'))).toBe(true);
    expect(v.node).toBe('22.24.0');
  }, 20_000);

  test('a runner release without an x64 digest is not taken: nothing unverified gets in', async () => {
    const { versions: v, notes } = await latestVersions(fake({ ...ALL, 'repos/falcondev-oss/github-actions-runner/': runnerRelease('2.339.0', false) }));
    expect(v.runner).toBeNull();
    expect(notes.some((n) => n.startsWith('runner: kept'))).toBe(true);
  });
});

test('goCacheVersions: the newest patch of each supported minor, newest first', () => {
  expect(goCacheVersions(['1.26.1', '1.27.0', '1.26.3', '1.27.2', 'nonsense'])).toEqual(['1.27.2', '1.26.3']);
});

test('nodeCacheVersions: the pinned lines, the newest LTS and the newest major, not the image\'s own', () => {
  const index: Array<{ version: string; lts: string | false }> = [{ version: 'v25.0.0', lts: false }, { version: 'v24.1.0', lts: 'x' }, { version: 'v24.0.0', lts: 'x' }, { version: 'v22.9.0', lts: 'y' }, { version: 'v20.1.0', lts: 'z' }];
  expect(nodeCacheVersions(index, ['20.0.0'], '22.9.0')).toEqual(['25.0.0', '24.1.0', '20.1.0']);
});
