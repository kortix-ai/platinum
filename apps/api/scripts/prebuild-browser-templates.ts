// Build this release's browser templates before the release takes traffic (browsers/service.ts
// prebuildBrowserTemplates says why). Run by infra/deploy-bundle.sh on each region's first node, from
// the newly staged tree, after the migrations and before any swap, with the control plane's own env:
//
//   systemd-run --wait --pipe --collect -p EnvironmentFile=/etc/platinum.env \
//     -p EnvironmentFile=-/etc/platinum/node.env -p WorkingDirectory=/opt/platinum/apps/api \
//     /root/.bun/bin/bun scripts/prebuild-browser-templates.ts
//
// Never fails a deploy: it exits 0 whatever it found (one summary line says what), and 0 when it
// cannot run at all. PT_PREBUILD_TIMEOUT_S (default 600) bounds the wait.
const timeoutS = Number(process.env.PT_PREBUILD_TIMEOUT_S ?? 600);
const t0 = Date.now();
try {
  // Imported here, not above: a module that refuses to load (an env this node lacks) is a line, not a crash.
  const { loadConfig } = await import('../src/config');
  const { prebuildBrowserTemplates } = await import('../src/browsers/service');
  await loadConfig();
  const r = await prebuildBrowserTemplates({ timeoutMs: (Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS : 600) * 1000 });
  const kinds = Object.entries(r.kinds).map(([k, s]) => `${k}=${s}`).join(' ');
  console.log(`[prebuild-browser-templates] ${r.outcome}: ${r.why}${kinds ? ` (${kinds})` : ''} in ${Math.round((Date.now() - t0) / 1000)} s`);
} catch (e) {
  console.log(`[prebuild-browser-templates] could not run (${(e as Error).message}); the keeper builds after the swap`);
}
process.exit(0);
