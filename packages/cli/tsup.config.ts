import { defineConfig, type Options } from 'tsup';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';

// Bundle the whole CLI into one ESM file for fast startup (no node_modules
// resolution at boot). Credentials live in a 0600 file (see auth.ts) — there is
// no native dependency, so the single bundle runs anywhere node 18+ does.
// The shebang on src/main.ts is preserved by tsup, which also chmod +x's output.
//
// Two builds. PTXP (`pt box`, `pt local`, `pt admin ptxp`, the TS `ptxp`) is an
// internal beta and never ships to npm:
//   bun run build            PUBLIC: dist/pt.js only, with src/internal.ts
//                            swapped for internal.public.ts (no PTXP code).
//                            This is what release-sdks.yml packs and publishes.
//   bun run build:internal   PT_CLI_BUILD=internal: dist/{pt,ptxp}.js and their
//                            -standalone twins, PTXP included.
// test/public-build.test.ts builds the public one and fails on any PTXP trace.
const internal = process.env.PT_CLI_BUILD === 'internal';

const SRC = fileURLToPath(new URL('./src/', import.meta.url));
const INTERNAL_SURFACE = join(SRC, 'internal.ts');
const PUBLIC_SURFACE = join(SRC, 'internal.public.ts');
const publicSurface = {
  name: 'public-surface',
  setup(build: any) {
    // Only this package's own `./internal` / `../internal` imports.
    build.onResolve({ filter: /^\.\.?\/(?:\.\.\/)*internal$/ }, (args: any) =>
      resolve(args.resolveDir, args.path + '.ts') === INTERNAL_SURFACE ? { path: PUBLIC_SURFACE } : undefined);
  },
};

const base: Options = {
  entry: internal ? { pt: 'src/main.ts', ptxp: 'src/ptxp.ts' } : { pt: 'src/main.ts' },
  format: ['esm'],
  target: 'node18',
  platform: 'node',
  bundle: true,
  clean: true,
  minify: false,
  splitting: false,
  // tsup externalizes package.json `dependencies` by default (they're resolved
  // from node_modules at runtime). The MCP server is inlined instead: its
  // `exports` points at raw .ts source (with .js-extension imports only a
  // bundler resolves), and it isn't published to npm — so plain `node
  // dist/pt.js mcp start` can only work if it's bundled in. The SDK rides along
  // so the single file (and the bun --compile bin) is self-contained.
  noExternal: ['@platinum-dev/mcp', '@platinum-dev/sdk'],
  loader: { '.json': 'json' } as const,
  esbuildPlugins: internal ? [] : [publicSurface],
};

export default defineConfig(internal ? [
  base,
  // The same CLI with every dependency inlined: the one file onboarding puts on
  // a box's home volume (~/.local/bin/pt), where no node_modules exists.
  { ...base, entry: { 'pt-standalone': 'src/main.ts', 'ptxp-standalone': 'src/ptxp.ts' }, clean: false, noExternal: [/.*/] },
] : [base]);
