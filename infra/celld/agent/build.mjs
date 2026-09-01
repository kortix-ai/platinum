// Bundle the cell worker for a V8 isolate target.
//
// The conditions matter: `workerd,worker,browser` is what makes the packages
// resolve their non-node entry points. Without it, pi-ai pulls the Anthropic
// SDK and node:http, and the bundle fails — which is the same wall that
// pi-coding-agent hits unconditionally.
import { build } from "esbuild";

const result = await build({
  entryPoints: ["src/worker.js"],
  bundle: true,
  format: "esm",
  platform: "browser",
  conditions: ["workerd", "worker", "browser"],
  external: ["node:*"],
  outfile: "dist/worker.js",
  metafile: true,
  logLevel: "info",
});
const bytes = Object.values(result.metafile.outputs)[0].bytes;
console.log(`bundled dist/worker.js — ${(bytes / 1024).toFixed(0)} KB`);
