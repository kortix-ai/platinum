// The names of the current global browser templates, one per kind (image.ts BROWSER_KINDS).
// Every browser create starts from one, so platform upkeep treats them as always in use: the
// never-used reaper leaves them alone (reconciler.ts reapNeverUsedTemplates), whatever the
// Browsers flag, since a flag switched off for a minute must not cost a rebuild when it comes back;
// and while Browsers are on (flags.browsers_enabled), the seed baker keeps their warm image on
// every host (seedBaker.ts statefulWarmEligible), however long a region goes without a browser of
// that kind. With Browsers off no browser can start from them, so their warm files age out like
// any other template's. A previous recipe is not current: it serves creates only while its
// successor builds, and ages out like any other template.
//
// The image is loaded on first use, so the modules that ask never import it at load.
import { K, cfgBool } from '../config';

let names: Promise<string[]> | null = null;
let override: string[] | null = null;

/** The current templates, whatever the flag: never reaped as unused. */
export async function currentBrowserTemplates(): Promise<string[]> {
  if (override) return override;
  return (names ??= import('./image')
    .then((m) => Object.values(m.BROWSER_KINDS).map((k) => k.template))
    .catch((e) => { names = null; console.warn(`[browsers] current template names not read: ${(e as Error)?.message ?? e}`); return []; }));
}

/** The current templates whose warm image every host keeps: only while Browsers are on. */
export async function warmBrowserTemplates(): Promise<string[]> {
  if (override) return override;
  return cfgBool(K.BROWSERS_ENABLED) ? currentBrowserTemplates() : [];
}

/** Tests: these names instead of the image's, whatever the flag; null goes back to the real ones.
 *  Int files share one database and run in parallel, so a fixture never takes a real template
 *  name (a ready global row under one would serve another file's creates). */
export function __setCurrentBrowserTemplatesForTest(v: string[] | null): void { override = v; }
