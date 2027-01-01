// The restored guest exports the create's env only once the file it reads is whole: the shell the
// hold runs (image.ts ENV_COMPLETE_WAIT's pt_env_ok) must agree byte for byte with the sum the
// control plane sends (service.ts withEnvSum). Run here with bash and dash on files written the
// way the host and the control plane write /etc/pt-env: KEY=VALUE lines, in any order, with other
// env around them.
import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ENV_COMPLETE_WAIT, SUM_ENV } from './image';
import { withEnvSum } from './service';
import { fingerprintEnv, fingerprintFor } from './fingerprint';

const fn = ENV_COMPLETE_WAIT.slice(0, ENV_COMPLETE_WAIT.indexOf('\n  pt_env=$('));
const shells = ['bash', 'dash'].filter((s) => Bun.which(s));
const dir = mkdtempSync(join(tmpdir(), 'envc-'));
const ok = (shell: string, content: string): boolean => {
  const f = join(dir, `env-${Math.random().toString(36).slice(2)}`);
  writeFileSync(f, content);
  const r = Bun.spawnSync([shell, '-c', `${fn}\npt_env_ok "$(cat '${f}')" && echo OK || echo NO`]);
  return r.stdout.toString().trim() === 'OK';
};
const file = (env: Record<string, string>, extra: string[] = ['KORTIX_X=1', 'HOME=/root']) =>
  [...extra.slice(0, 1), ...Object.entries(env).reverse().map(([k, v]) => `${k}=${v}`), ...extra.slice(1)].join('\n') + '\n';

const env = withEnvSum({ PT_BROWSER_START: '1', ...fingerprintEnv(fingerprintFor('bpf_envc', { country: 'DE' })), PT_BROWSER_CDP_ACCESS: 'restricted' });

test('the create sends START=2 and a sum; an env without START is left alone', () => {
  expect(env.PT_BROWSER_START).toBe('2');
  expect(env[SUM_ENV]).toMatch(/^[0-9a-f]{64}$/);
  expect(withEnvSum({ FOO: '1' })).toEqual({ FOO: '1' });
});

for (const sh of shells) {
  test(`${sh}: a whole file passes, in any order, with other env around it`, () => {
    expect(ok(sh, file(env))).toBe(true);
    expect(ok(sh, Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')).toBe(true);
  });
  test(`${sh}: a torn or spliced file does not`, () => {
    const lines = file(env).split('\n');
    expect(ok(sh, lines.filter((l) => !l.startsWith('PT_BROWSER_FP=')).join('\n'))).toBe(false);   // a line missing
    expect(ok(sh, file({ ...env, PT_BROWSER_FP: env.PT_BROWSER_FP.slice(0, 900) + env.PT_BROWSER_FP.slice(400) }))).toBe(false); // spliced
    expect(ok(sh, file(env).slice(0, file(env).indexOf('PT_BROWSER_UA=') + 30))).toBe(false);       // cut mid-file
    expect(ok(sh, 'HOME=/root\n')).toBe(false);                                                      // nothing yet
  });
  test(`${sh}: START=1 (an older API) is taken as before`, () => {
    expect(ok(sh, 'PT_BROWSER_START=1\nPT_BROWSER_TZ=UTC\n')).toBe(true);
  });
}

test('the hold snippet waits on the file, then exports from the snapshot it checked', () => {
  expect(ENV_COMPLETE_WAIT).toContain('until pt_env_ok "$pt_env"');
  expect(shells.length).toBeGreaterThan(0);
});
