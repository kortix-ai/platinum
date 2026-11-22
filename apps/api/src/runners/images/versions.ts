// Runners: the versions baked into a runner image, each pinned with the hash
// the build checks it against. A version bump is a change here; the template
// name (recipe.ts) follows on its own.
//
// Integrity: the Actions runner, Node and the tool-cache Pythons are checked
// against the sha256 pinned below (taken from the release's asset digests).
// Every other download is checked at build time against its vendor's
// checksum file or signature (recipe.ts).

export type Arch = 'x64' | 'arm64';

/** The GitHub Actions runner (actions/runner releases), per architecture. */
export const RUNNER = {
  version: '2.338.0',
  url: (arch: Arch) => `https://github.com/actions/runner/releases/download/v${RUNNER.version}/actions-runner-linux-${arch}-${RUNNER.version}.tar.gz`,
  sha256: {
    x64: 'af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32',
    arm64: '628b4a7258487b80c1d3c221095a7ded349f5ae0175fd3dfab708d07428f041b',
  } as Record<Arch, string>,
};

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
