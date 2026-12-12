// What a create puts in a browser's env for its screen (service.ts drawFingerprint, then
// fingerprint.ts fingerprintEnv), and what the headful display does with it (image.ts workarea.sh,
// run here with openbox, xprop and setpriv stood in for): the whole path, so a headful Windows
// fingerprint's taskbar is proven from the create, not from a hand-made env.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fingerprintEnv } from './fingerprint';
import { HEADFUL_SCREEN, HEADFUL_SUPERVISOR, guestFiles } from './image';
import { drawFingerprint } from './service';

/** The display's openbox config and the window manager calls after workarea.sh ran with this env;
 *  the stand-in xprop shows the work area the window manager would (`area`). */
function display(env: Record<string, string>, area: string) {
  const d = mkdtempSync(join(tmpdir(), 'draw-workarea-'));
  const bin = join(d, 'bin');
  mkdirSync(bin);
  writeFileSync(join(d, 'rc.xml'), '<openbox_config/>\n');
  writeFileSync(join(d, 'openbox.xml'), 'started\n');
  writeFileSync(join(bin, 'setpriv'), '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'openbox'), `#!/bin/sh\necho "openbox $*" >>${d}/calls\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'xprop'), `#!/bin/sh\necho "_NET_WORKAREA(CARDINAL) = ${area}"\n`, { mode: 0o755 });
  const script = guestFiles(HEADFUL_SUPERVISOR)['workarea.sh'].replaceAll('/etc/xdg/openbox/rc.xml', join(d, 'rc.xml'));
  const r = Bun.spawnSync(['sh', '-c', `R=${d}; o=$R/openbox.xml\n${script}\necho pt-after`], { env: { PATH: `${bin}:${process.env.PATH}`, ...env } });
  expect(r.stdout.toString()).toBe('pt-after\n');
  const read = (f: string) => { try { return readFileSync(join(d, f), 'utf8'); } catch { return ''; } };
  return { xml: read('openbox.xml'), calls: read('calls').trim() };
}

test('a headful browser keeps its drawn OS bars: a Windows taskbar at the bottom, the GNOME and macOS bars at the top', () => {
  const cases = [
    { platform: 'windows', top: 0, bottom: 48, xml: '<openbox_config><margins><top>0</top><bottom>48</bottom></margins></openbox_config>\n' },
    // Linux's bar is the display's own: the display is left as it started.
    { platform: 'linux', top: 32, bottom: 0, xml: 'started\n' },
    { platform: 'mac', top: 25, bottom: 0, xml: '<openbox_config><margins><top>25</top><bottom>0</bottom></margins></openbox_config>\n' },
  ] as const;
  for (const c of cases) {
    for (const seed of ['brw_a', 'brw_b', 'prf_c']) {
      const fp = drawFingerprint(seed, 'headful', { platform: c.platform });
      // The display's screen, and a maximized window: the screen less the bars.
      expect(fp.screen).toEqual({ width: HEADFUL_SCREEN.width, height: HEADFUL_SCREEN.height });
      expect(fp.workArea).toEqual({ top: c.top, bottom: c.bottom });
      expect(fp.window).toEqual({ width: 1920, height: 1080 - c.top - c.bottom });
      const env = fingerprintEnv(fp);
      expect(env.PT_BROWSER_SCREEN).toBe(`{0,0 1920x1080 workAreaTop=${c.top} workAreaBottom=${c.bottom}}`);
      expect(env.PT_BROWSER_WINDOW).toBe(`1920,${1080 - c.top - c.bottom}`);
      const shown = display(env, `0, ${c.top}, 1920, ${1080 - c.top - c.bottom}`);
      expect(shown.xml).toBe(c.xml);
      expect(shown.calls).toBe(c.xml === 'started\n' ? '' : 'openbox --reconfigure');
    }
  }
  // A Windows window is 1920x1032 below no bar (Windows' taskbar is at the bottom).
  expect(fingerprintEnv(drawFingerprint('brw_a', 'headful', { platform: 'windows' })).PT_BROWSER_WINDOW_POS).toBe('0,0');
});

test('a headless browser keeps its whole drawn screen', () => {
  for (const platform of ['windows', 'linux', 'mac'] as const) {
    const fp = drawFingerprint('brw_a', 'headless', { platform });
    expect(fp.window.height).toBe(Math.min(fp.screen.height - fp.workArea.top - fp.workArea.bottom, 1080));
  }
});
