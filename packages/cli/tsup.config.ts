import { defineConfig } from 'tsup';

// Bundle the whole CLI into one ESM file for fast startup (no node_modules
// resolution at boot). The native keychain is kept external + optional so the
// package installs even where prebuilt binaries aren't available (file fallback).
// The shebang on src/main.ts is preserved by tsup, which also chmod +x's output.
export default defineConfig({
  entry: { pt: 'src/main.ts' },
  format: ['esm'],
  target: 'node18',
  platform: 'node',
  bundle: true,
  clean: true,
  minify: false,
  splitting: false,
  external: ['@napi-rs/keyring'],
  loader: { '.json': 'json' },
});
