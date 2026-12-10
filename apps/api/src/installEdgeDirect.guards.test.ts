// Source-level guard: the one-command installer (GET /install.sh, inline in server.ts)
// installs the direct listener's units exactly as infra/scripts/host-install.sh does.
//
// Prod 2026-12-09: #4305 added the units to host-install.sh and to the deploy-hosts
// roll, not to this installer. Two hosts joined from it with no platinum-edge-direct*
// units until their first roll, so the listener could not be turned on there and its
// watchdog did not exist. The listener stays off until an operator enables it per
// host: the installer installs its unit, never enables or starts it.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'server.ts'), 'utf8');
const HOST_INSTALL = readFileSync(join(import.meta.dir, '..', '..', '..', 'infra', 'scripts', 'host-install.sh'), 'utf8');

/** The generated script's edge stage, as bash (template escapes undone). */
function edgeStage(): string {
  const start = SRC.indexOf('stage "6c/10 edge-proxy (Bun) on :${edgePort}"');
  const end = SRC.indexOf('const deployKeyStage', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return SRC.slice(start, end).replace(/\\([\\$`])/g, '$1');
}

const DIRECT_UNIT = /infra\/systemd\/((?:platinum-edge-direct|platinum-direct-fleet)[A-Za-z0-9.-]*\.(?:service|timer))/g;
const hostInstallUnits = [...new Set([...HOST_INSTALL.matchAll(DIRECT_UNIT)].map((m) => m[1]!))].sort();

test('host-install.sh names the direct listener units (the reference this guard compares to)', () => {
  expect(hostInstallUnits).toContain('platinum-edge-direct.service');
  expect(hostInstallUnits).toContain('platinum-edge-direct-watchdog.timer');
  expect(hostInstallUnits).toContain('platinum-direct-fleet.timer');
});

test('install.sh installs every direct listener unit host-install.sh installs', () => {
  const stage = edgeStage();
  const installed = [...new Set([...stage.matchAll(DIRECT_UNIT)].map((m) => m[1]!))].sort();
  expect(installed).toEqual(hostInstallUnits);
  // Installed into /etc/systemd/system with the edge's own units, before the reload.
  const block = stage.slice(stage.indexOf('install -m 0644'), stage.indexOf('systemctl daemon-reload'));
  for (const u of hostInstallUnits) expect(block).toContain(`infra/systemd/${u}`);
});

test('install.sh arms the direct watchdog and links the fleet timer once the edge listens, as host-install.sh does', () => {
  const stage = edgeStage();
  const listening = stage.indexOf('[install] edge-proxy active on');
  expect(listening).toBeGreaterThan(-1);
  const watchdog = stage.indexOf('systemctl enable --now platinum-edge-direct-watchdog.timer');
  const fleet = stage.indexOf('systemctl enable platinum-direct-fleet.timer');
  expect(watchdog).toBeGreaterThan(listening);
  expect(fleet).toBeGreaterThan(listening);
  expect(HOST_INSTALL).toContain('systemctl enable --now platinum-edge-direct-watchdog.timer');
  expect(HOST_INSTALL).toContain('systemctl enable platinum-direct-fleet.timer');
});

test('install.sh never enables or starts the direct listener itself', () => {
  const stage = edgeStage();
  expect(stage).not.toMatch(/systemctl\s+(?:enable|start|restart)[^\n]*\bplatinum-edge-direct(?:\.service)?(?=\s|$)/m);
});
