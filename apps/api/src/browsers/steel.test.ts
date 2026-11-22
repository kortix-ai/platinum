// The browser template's entrypoint reaches the guest through two shells: the
// build writes it into /sbin/pt-app inside an unquoted heredoc, as
// `exec sh -c "<entrypoint>"` (infra/scripts/template-from-docker.sh), and the
// guest's sh reads that line at boot. This replays both steps and checks that
// the supervisor script arrives byte for byte and parses.

import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STEEL_ENV, STEEL_PORT, STEEL_SUPERVISOR, STEEL_TEMPLATE_BUILD, cdpProbeCmd, cdpProbeOk } from './steel';

test('the browser launches without the recording extension', () => {
  // The server drops each launch flag equal to one of FILTER_CHROME_ARGS split on spaces.
  const dropped = STEEL_ENV.FILTER_CHROME_ARGS.split(' ');
  for (const flag of ['--load-extension=/app/api/extensions/recorder', '--disable-extensions-except=/app/api/extensions/recorder']) {
    expect(dropped).toContain(flag);
  }
});

test('the supervisor reaches the guest unchanged through the build heredoc and sh -c', () => {
  const dir = mkdtempSync(join(tmpdir(), 'steel-ep-'));
  const ptApp = join(dir, 'pt-app');
  // The build step, as template-from-docker.sh writes an explicit entrypoint.
  const build = Bun.spawnSync(['bash', '-c', `cat > "$OUT" << EOF\n#!/bin/sh\nexec sh -c "$ENTRYPOINT_MODE"\nEOF`], {
    env: { ...process.env, OUT: ptApp, ENTRYPOINT_MODE: STEEL_TEMPLATE_BUILD.entrypoint },
  });
  expect(build.exitCode).toBe(0);
  // The boot step, with the program sh -c would run printed instead of run.
  const printed = join(dir, 'pt-app.print');
  writeFileSync(printed, readFileSync(ptApp, 'utf8').replace('exec sh -c ', 'printf %s '));
  const boot = Bun.spawnSync(['sh', printed]);
  expect(boot.stdout.toString()).toBe(STEEL_SUPERVISOR);
  expect(Bun.spawnSync(['sh', '-n', '-c', STEEL_SUPERVISOR]).exitCode).toBe(0);
});

test('the readiness probe is a CDP WebSocket through the port clients use, and parses', () => {
  const [sh, c, script] = cdpProbeCmd(15);
  expect([sh, c]).toEqual(['sh', '-c']);
  // What node is handed once sh has removed its quoting.
  const js = Bun.spawnSync(['sh', '-c', script.replace('exec node -e ', 'printf %s ')]).stdout.toString();
  expect(js).toContain(`new WebSocket('ws://127.0.0.1:${STEEL_PORT}/')`);
  expect(js).toContain("method:'Browser.getVersion'");
  expect(() => new Function(js)).not.toThrow();
  expect(cdpProbeOk({ exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/156.0.8078.79"}\n' })).toBe(true);
  expect(cdpProbeOk({ exit_code: 1, stdout: '' })).toBe(false);
});

test('the supervisor watches CDP on the port clients use and kills a server that stops answering', () => {
  // The watch's program as node gets it once sh has removed the double quotes.
  const watch = STEEL_SUPERVISOR.match(/node -e "([^"]*)"/);
  expect(watch).not.toBeNull();
  const js = watch![1];
  expect(js).toContain(`new WebSocket('ws://127.0.0.1:${STEEL_PORT}/')`);
  expect(js).toContain("method:'Browser.getVersion'");
  expect(js).toContain('setTimeout(()=>fin(),5000)');
  expect(() => new Function(js)).not.toThrow();
  expect(STEEL_SUPERVISOR).toContain('kill -9 $s');
});
