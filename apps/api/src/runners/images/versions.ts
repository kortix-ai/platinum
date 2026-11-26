// Runners: the versions baked into a runner image, each pinned with the hash
// the build checks it against. A version bump is a change here; the template
// name (recipe.ts) follows on its own.
//
// Integrity: Node and the tool-cache Pythons are checked against the sha256
// pinned below (taken from the release's asset digests); the Actions runner
// against options.ts's.
// Every other download is checked at build time against its vendor's
// checksum file or signature (recipe.ts).

export type Arch = 'x64' | 'arm64';

/** The image's own tools: on PATH without a setup-* action. */
export const TOOLS = {
  node: '22.23.3', bun: '1.3.14', go: '1.25.1', gh: '2.76.0', supabase: '2.34.3',
  // `install-deps` (the OS libraries every browser needs) and the newest
  // Chromium in the image.
  playwright: '1.64.1',
};

export const NODE_SHA256: Record<Arch, string> = {
  x64: 'df450af89261115ef9f9e3830c3eeb2cc9213b63c720b1af623cb5dcbe2e02de',
  arm64: 'a44aeb94849a299b22df10b9e622ec2f605c2183501bc40590705131de7c740f',
};

// The rest of the toolchain GitHub's ubuntu images carry. Pinned by hand:
// these are what a workflow calls without a setup-* action, and a silent
// major bump of kubectl or Terraform under someone's workflow is worse than a
// stale minor.
export const TOOLCHAIN = {
  /** setup-node finds these in the tool cache next to TOOLS.node. */
  nodeCache: ['24.22.0'],
  /** setup-go finds these in the tool cache next to TOOLS.go (the two Go releases upstream supports). */
  goCache: ['1.27.2', '1.26.9'],
  /** Older Playwright releases whose Chromium is in the image next to TOOLS.playwright's
   *  (~700 MB each). None for now: 1.63's Chromium download hangs from the build slice. */
  playwrightBrowsers: [] as string[],
  /** In the runner's corepack cache, so a project pinned to one of them does not download it. */
  packageManagers: ['pnpm@10.34.7', 'pnpm@11.28.6', 'pnpm@12.14.0', 'yarn@1.22.22', 'yarn@4.18.1'],
  kubectl: '1.37.1', helm: '3.22.1', terraform: '1.16.6', yq: '4.54.1', awscli: '2.38.1', rustup: '1.29.1',
  maven: '3.10.0', gradle: '9.8.1', buildx: '0.26.1', compose: '2.39.2',
  /** Temurin 17 (the default Java): release tag, file version, tool-cache folder (setup-java's spelling, + as -). */
  java17: { tag: 'jdk-17.0.20.1+1', file: '17.0.20.1_1', cache: '17.0.20-101' },
};

// Python builds from actions/python-versions (what setup-python downloads),
// for the tool cache. Built per Ubuntu release; hashes are the release
// assets' sha256 digests.
export const PYTHON_CACHE: Array<{ version: string; release: string; sha256: Record<string, string> }> = [
  { version: '3.11.17', release: '3.11.17-36876195594', sha256: {
    '22.04-x64': '9f7233ce8c4dacb2112c52842d6eb21be6e43907234f74c5a34f29bbba441eab', '22.04-arm64': 'd6d9d8fb8b94e9a3139bb0076a5c035b03e9c16f76ac4e63cd9d7061b328ad82',
    '24.04-x64': 'ae713815fe406a06f1691856f697a0b1e58b3e986f44e62f0cd0bca2424f1aac', '24.04-arm64': 'a7a7bb9e6b50483f393d1c44c87aa87677a0464a9e3b07f33ee5b31ce155c6ef',
  } },
  { version: '3.12.15', release: '3.12.15-36805895057', sha256: {
    '22.04-x64': 'fd34adcd9e6e73402f9c54fb5b7dab6e15fb77f21706fe5e95a5462b10961afc', '22.04-arm64': '753766e28452fe7946c9e7bab7428c02ece786da64d066af9bd390ac38ae3b79',
    '24.04-x64': 'fcb672b0437c2d8df5565b7cc250b2b0d7455e2b8d6a4a107cfa6f2efe4f7ed8', '24.04-arm64': 'c537f7852633f9a6d909181528e263087ad815cc44d52ed226992b70b2648f44',
  } },
  { version: '3.13.16', release: '3.13.16-36805956071', sha256: {
    '22.04-x64': '1b505e67454851c1a91774a23d4cf9615db2d48a90fc0f50579e35c28e9e91b0', '22.04-arm64': '1e3fe99c813710957d336e3ef4feef3a6d474fd192e20124aae67417dea8dcdd',
    '24.04-x64': 'd6f5f504043400592e9dcf368ba262c64d998608646cc22281b5a75beecbc872', '24.04-arm64': '0e923697b278f1a21ac403838a4238b659200726d8983c3f271a120e76090f0e',
  } },
  { version: '3.14.8', release: '3.14.8-36806082737', sha256: {
    '22.04-x64': '3b6ca0860f3e23ca51901c78b7c945253ef35b9938dbc6529a5fea2183342363', '22.04-arm64': '098ad93f3b888704c908c2c0ed7937e9b5136c56aa143e287574a5d88b716fac',
    '24.04-x64': 'fa74abc70a55c10f6631967784878704eef81bbde9b8ec27469534f6ba997cb3', '24.04-arm64': 'c3e32f230e21eae0bc775ff59da22363a9c73416bd92966e5d859eff8ec7cd10',
  } },
];

/** The tool download names for one architecture (vendors spell it differently). */
export const archNames = (arch: Arch) => arch === 'x64'
  ? { node: 'x64', bun: 'x64', go: 'amd64', gnu: 'x86_64', temurin: 'x64', javaEnv: 'X64' }
  : { node: 'arm64', bun: 'aarch64', go: 'arm64', gnu: 'aarch64', temurin: 'aarch64', javaEnv: 'ARM64' };

// ── refreshed versions (the rebuild pipeline, pipeline.ts) ───────────────────
//
// What a rebuild bakes: the image's own tools, the tool-cache Nodes and Gos,
// and the Actions runner, each looked up fresh by latestVersions(). A refresh
// stays on the pinned line (Node 22, Go 1.25, Bun 1, ...): a new major is a
// deliberate change made above, not something a scheduled job slips into
// every workflow. Every lookup that fails keeps the pin, so a vendor being
// down delays a bump instead of failing the build.
//
// Integrity is unchanged by a refresh: Bun, Go, gh and Supabase are checked
// against their vendor's checksum file for whatever version is chosen, Node
// against its SHASUMS256.txt when it is not the pinned version, and the
// runner against the sha256 GitHub records for the release asset (taken from
// the same release the version comes from, per architecture).

export type ToolVersions = {
  node: string; bun: string; go: string; gh: string; supabase: string; playwright: string;
  /** null: the runner pinned in options.ts. `flavor`: whose releases the version is from. */
  runner: { flavor: string; version: string; sha256: Partial<Record<Arch, string>> } | null;
  /** Tool-cache Nodes and Gos next to the image's own (setup-node, setup-go). Absent: TOOLCHAIN's. */
  nodeCache?: string[];
  goCache?: string[];
};

/** The pins: what the recipe builds when nothing is refreshed. */
export const PINNED: ToolVersions = { ...TOOLS, runner: null };

const SEMVER = /^\d+\.\d+\.\d+$/;
const semverDesc = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return (y![0]! - x![0]!) || (y![1]! - x![1]!) || (y![2]! - x![2]!);
};
const majorOf = (v: string) => v.split('.')[0]!;
const minorOf = (v: string) => v.split('.').slice(0, 2).join('.');

// Floating versions in setup-* steps resolve to one exact release and are
// found in the tool cache only if that release is there:
// - setup-go `stable` / `oldstable` resolve to the newest patch of the two
//   supported Go releases (go.dev/dl), then look for exactly that version.
// - setup-node `latest` / `current` / `node` resolve to the newest release
//   (nodejs.org/dist/index.json); `lts/*` resolves to the newest LTS major
//   and then takes any version of that major in the cache.
// So a rebuild keeps the newest patch of each cached line, plus the newest
// LTS major and the newest release. A pin that has fallen behind by one patch
// makes every such job download the toolchain.

/** Newest patch of each Go minor in `stable` (go.dev's supported releases), newest first, at most `count` minors. */
export function goCacheVersions(stable: readonly string[], count = 2): string[] {
  const byMinor = new Map<string, string>();
  for (const v of stable.filter((v) => SEMVER.test(v)).sort(semverDesc)) if (!byMinor.has(minorOf(v))) byMinor.set(minorOf(v), v);
  return [...byMinor.values()].slice(0, count);
}

/**
 * The tool-cache Nodes: the newest patch of each line in `lines`, of the
 * newest LTS major and of the newest major, leaving out `own`'s major (the
 * image's Node, cached on its own). `index` is nodejs.org's index.json.
 */
export function nodeCacheVersions(index: ReadonlyArray<{ version: string; lts?: string | false | null }>, lines: readonly string[], own: string): string[] {
  const rel = index.map((x) => ({ v: x.version.replace(/^v/, ''), lts: !!x.lts })).filter((x) => SEMVER.test(x.v)).sort((a, b) => semverDesc(a.v, b.v));
  const newest = new Map<string, string>();
  for (const x of rel) if (!newest.has(majorOf(x.v))) newest.set(majorOf(x.v), x.v);
  const want = new Set(lines.map(majorOf));
  const lts = rel.find((x) => x.lts);
  if (lts) want.add(majorOf(lts.v));
  if (rel[0]) want.add(majorOf(rel[0].v));
  want.delete(majorOf(own));
  return [...want].map((m) => newest.get(m)).filter((v): v is string => !!v).sort(semverDesc);
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const sameLine = (pin: string, v: string, depth: number) =>
  pin.split('.').slice(0, depth).join('.') === v.split('.').slice(0, depth).join('.');

async function getJson<T>(f: Fetch, url: string): Promise<T> {
  let last: unknown;
  // The network is flaky; three tries with a short backoff.
  for (let i = 0; i < 3; i++) {
    try {
      const r = await f(url, { headers: { accept: 'application/json', 'user-agent': 'platinum-runner-images' }, signal: AbortSignal.timeout(15_000) });
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return await r.json() as T;
    } catch (e) {
      last = e;
      await new Promise((res) => setTimeout(res, 300 * 2 ** i));
    }
  }
  throw last;
}

type GhRelease = { tag_name: string; assets?: Array<{ name: string; digest?: string | null }> };

/** Where each runner flavour's releases come from (options.ts has their download URLs). */
export const RUNNER_RELEASES: Record<string, string> = {
  upstream: 'actions/runner',
  falcondev: 'falcondev-oss/github-actions-runner',
};

/**
 * The newest version of each tool on its pinned line, and the newest Actions
 * runner of `flavor`. Returns what it chose and a note for every tool it
 * could not look up (kept at the pin), plus one when actions/runner has a
 * release the flavour has not caught up with yet (GitHub stops sending jobs
 * to a runner that falls too far behind, so that wants a person's eyes).
 */
export async function latestVersions(f: Fetch = fetch, pin: ToolVersions = PINNED, flavor = 'falcondev'): Promise<{ versions: ToolVersions; notes: string[] }> {
  const notes: string[] = [];
  const v: ToolVersions = { ...pin };
  const tryOne = async (tool: string, fn: () => Promise<void>) => {
    try { await fn(); } catch (e) {
      const kept = (pin as Record<string, unknown>)[tool];
      notes.push(`${tool}: kept ${kept ? JSON.stringify(kept) : 'the pin'} (${String(e).slice(0, 120)})`);
    }
  };
  const ghLatest = async (repo: string) => getJson<GhRelease>(f, `https://api.github.com/repos/${repo}/releases/latest`);
  const onMajor = (tool: 'bun' | 'gh' | 'supabase' | 'playwright', t: string) => {
    if (!SEMVER.test(t) || !sameLine(pin[tool], t, 1)) throw new Error(`latest ${t} is off the pinned major`);
    v[tool] = t;
  };
  let upstreamRunner: string | null = null;
  await Promise.all([
    tryOne('node', async () => {
      const list = await getJson<Array<{ version: string; lts?: string | false }>>(f, 'https://nodejs.org/dist/index.json');
      const hit = list.map((x) => x.version.replace(/^v/, '')).find((x) => SEMVER.test(x) && sameLine(pin.node, x, 1));
      if (!hit) throw new Error('no release on the pinned major');
      v.node = hit;
      const cache = nodeCacheVersions(list, pin.nodeCache ?? TOOLCHAIN.nodeCache, hit);
      if (cache.length) v.nodeCache = cache;
    }),
    tryOne('go', async () => {
      const list = await getJson<Array<{ version: string; stable: boolean }>>(f, 'https://go.dev/dl/?mode=json');
      const stable = list.filter((x) => x.stable).map((x) => x.version.replace(/^go/, ''));
      // The tool-cache Gos first: go.dev lists only the two supported
      // releases, which the image's own Go line may have left.
      const cache = goCacheVersions(stable);
      if (cache.length) v.goCache = cache;
      const hit = stable.find((x) => SEMVER.test(x) && sameLine(pin.go, x, 2));
      if (!hit) throw new Error('no stable release on the pinned minor');
      v.go = hit;
    }),
    tryOne('bun', async () => onMajor('bun', (await ghLatest('oven-sh/bun')).tag_name.replace(/^bun-v/, ''))),
    tryOne('gh', async () => onMajor('gh', (await ghLatest('cli/cli')).tag_name.replace(/^v/, ''))),
    tryOne('supabase', async () => onMajor('supabase', (await ghLatest('supabase/cli')).tag_name.replace(/^v/, ''))),
    tryOne('playwright', async () => onMajor('playwright', (await getJson<{ version: string }>(f, 'https://registry.npmjs.org/playwright/latest')).version)),
    tryOne('runner', async () => {
      const repo = RUNNER_RELEASES[flavor];
      if (!repo) throw new Error(`no release source for the ${flavor} runner`);
      const rel = await ghLatest(repo);
      const t = rel.tag_name.replace(/^v/, '');
      if (!SEMVER.test(t) || !sameLine('2.0.0', t, 1)) throw new Error(`latest ${t} is off the 2.x line`);
      const sha256: Partial<Record<Arch, string>> = {};
      for (const arch of ['x64', 'arm64'] as const) {
        const d = rel.assets?.find((a) => a.name === `actions-runner-linux-${arch}-${t}.tar.gz`)?.digest ?? '';
        const m = /^sha256:([0-9a-f]{64})$/.exec(d);
        if (m) sha256[arch] = m[1];
      }
      if (!sha256.x64) throw new Error(`release ${t} has no x64 asset digest`);
      v.runner = { flavor, version: t, sha256 };
    }),
    // actions/runner itself, for the note below: a fork lags it.
    flavor === 'upstream' ? Promise.resolve() : ghLatest(RUNNER_RELEASES.upstream!)
      .then((r) => { upstreamRunner = r.tag_name.replace(/^v/, ''); }).catch(() => {}),
  ]);
  const ours = v.runner?.version ?? null;
  const up = upstreamRunner as string | null;
  if (up && ours && SEMVER.test(up) && semverDesc(up, ours) < 0) {
    notes.push(`runner: actions/runner ${up} is out; the ${flavor} runner is at ${ours}`);
  }
  return { versions: v, notes };
}
