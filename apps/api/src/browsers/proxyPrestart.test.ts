// Prestart (image.ts PROXY_PRESTART, guest/cdp-proxy.cjs): a builder captured with PROXY_PRESTART_ENV
// starts the CDP proxy before its hold, marks itself ready only once the proxy is parked, and a restored
// browser's hold hands the proxy the create's whole env before it releases it. Without the env the
// supervisor is the one it always was.
import { expect, test } from 'bun:test';
import { BROWSER_SUPERVISOR, HEADFUL_SUPERVISOR, PROXY_PRESTART_ENV, guestFiles } from './image';

const inline = (sup: string) => sup.replace('. $R/hold.sh\n', guestFiles(sup)['hold.sh']);

for (const [name, sup] of [['headless', BROWSER_SUPERVISOR], ['headful', HEADFUL_SUPERVISOR]] as const) {
  test(`${name}: the proxy is prestarted before the hold, only in a builder that asked, and never twice`, () => {
    const s = inline(sup);
    const gate = s.indexOf(`[ -n "$${PROXY_PRESTART_ENV}" ] && [ -n "$PT_BROWSER_CAPTURE" ] && [ -z "$PT_BROWSER_LIVE_CLASS" ]`);
    const parkedStart = s.indexOf('PT_PROXY_PRESTART_FIFO=/run/pt-browser/prestart/go PT_PROXY_PRESTART_PARKED=/run/pt-browser/prestart-k/parked PT_PROXY_RELEASE_ENV=/run/pt-browser/prestart/release.env');
    const hold = s.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]; then');
    const normal = s.indexOf('if [ -n "$pt_prestart" ]; then\n  (umask 077; printf');
    expect(gate).toBeGreaterThan(0);
    expect(parkedStart).toBeGreaterThan(gate);
    expect(hold).toBeGreaterThan(parkedStart);
    // The cold-boot loop starts only when the prestart did not.
    expect(normal).toBeGreaterThan(hold);
    // A restart of a prestarted proxy exports the create's env first, and waits for it before the release.
    const restart = s.slice(parkedStart, hold);
    expect(restart).toContain('until [ -f /run/pt-browser/prestart/release.env ]; do sleep 0.05; done');
    expect(restart).toContain('done </run/pt-browser/prestart/release.env');
  });

  test(`${name}: the builder is ready only once the proxy is parked, and the release follows the whole env`, () => {
    const s = inline(sup);
    const hold = s.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]; then');
    const parked = s.indexOf('until [ -f /run/pt-browser/prestart-k/parked ]', hold);
    const ready = s.indexOf(': >/run/pt-browser/warm\n', hold);
    const envWait = s.indexOf('. $R/env-wait.sh', hold);
    const exported = s.indexOf('PT_BROWSER_*=*) export "$l";; esac; done <<PTENV', hold);
    const fresh = s.indexOf('restored from the template image; starting a fresh Chromium', hold);
    const doh = s.indexOf('sh $R/doh.sh', fresh);
    const handed = s.indexOf(`grep '^PT_BROWSER_' >/run/pt-browser/prestart/release.env.new`, hold);
    // In the background: a proxy that died during the hold has no reader, and nothing waits on it.
    const released = s.indexOf(`(timeout 30 sh -c 'echo go >/run/pt-browser/prestart/go' || echo "[pt-browser] WARNING: the prestarted CDP proxy did not take its release") &\n`, hold);
    expect(parked).toBeGreaterThan(hold);
    expect(ready).toBeGreaterThan(parked);
    expect(envWait).toBeGreaterThan(ready);
    expect(exported).toBeGreaterThan(envWait);
    expect(fresh).toBeGreaterThan(exported);
    // Released where a cold boot starts its proxy: after the hold and the policies.
    expect(doh).toBeGreaterThan(fresh);
    expect(handed).toBeGreaterThan(doh);
    expect(released).toBeGreaterThan(handed);
  });

  test(`${name}: a builder whose proxy never parks takes its image without the prestart`, () => {
    const s = inline(sup);
    const hold = s.indexOf('if [ -n "$PT_BROWSER_CAPTURE" ]; then');
    const parked = s.indexOf('until [ -f /run/pt-browser/prestart-k/parked ]', hold);
    const ready = s.indexOf(': >/run/pt-browser/warm\n', hold);
    const wait = s.slice(parked, ready);
    // The loop's pid is kept where it starts, and only a node started with the prestart's env is killed.
    expect(s.slice(0, hold)).toContain('done) &\npt_prestart_loop=$!\n');
    expect(wait).toContain('kill -9 "$pt_prestart_loop"');
    expect(wait).toContain(`for p in $(pgrep -u kernel -f '^node /run/pt-browser/cdp-proxy.js'); do grep -qz '^PT_PROXY_PRESTART_FIFO=' /proc/$p/environ 2>/dev/null && kill -9 $p; done`);
    // pt_prestart unset before the image is taken: every restore starts its proxy the cold way.
    expect(wait).toContain('pt_prestart=; fi; fi');
  });

  test(`${name}: the create's env file is never readable by others, even before its chmod`, () => {
    const s = inline(sup);
    expect(s).toContain(`(umask 077; printf '%s\\n' "$pt_env" | grep '^PT_BROWSER_' >/run/pt-browser/prestart/release.env.new); chown -h root:kernel`);
  });

  test(`${name}: the supervisor with its hold is valid shell`, () => {
    const r = Bun.spawnSync(['sh', '-n', '-c', inline(sup)]);
    expect(r.stderr.toString()).toBe('');
    expect(r.exitCode).toBe(0);
  });
}
