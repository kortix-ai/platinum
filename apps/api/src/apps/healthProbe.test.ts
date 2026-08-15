import { expect, test } from 'bun:test';
import { HealthPathZ, healthProbeCommand } from './healthProbe';

test('health paths reject request splitting and non-origin-form input', () => {
  for (const path of ['ready', '/ready\r\nHost: attacker', '/ready path', '/ready#ignored']) {
    expect(HealthPathZ.safeParse(path).success).toBe(false);
  }
  expect(HealthPathZ.parse('/ready?deep=1')).toBe('/ready?deep=1');
});

test('health probe keeps tenant-controlled syntax out of the shell program', () => {
  const path = "/ready?x=$(touch%20/tmp/pwned)&q='";
  const cmd = healthProbeCommand(8080, path);
  expect(cmd.slice(0, 3)).toEqual(['sh', '-c', expect.any(String)]);
  expect(cmd[2]).not.toContain(path);
  expect(cmd.slice(3)).toEqual(['platinum-health-probe', '8080', path]);
  expect(cmd[2]).toContain('path="$2"');
  expect(cmd[2]).toContain('"$url"');
});
