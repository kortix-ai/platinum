// The names of the current global browser templates, one per kind (image.ts BROWSER_KINDS).
// While Browsers are on, every browser create starts from one, so platform upkeep treats them as
// always in use: the seed baker keeps their warm image on every host (seedBaker.ts
// statefulWarmEligible) and the never-used reaper leaves them alone (reconciler.ts
// reapNeverUsedTemplates), however long a region goes without a browser of that kind. A previous
// recipe is not current: it serves creates only while its successor builds, and ages out like any
// other template. With Browsers off (flags.browsers_enabled) nothing can start from them, so
// nothing is pinned and they age out like the rest.
//
// The image is loaded on first use, so the modules that ask never import it at load.
import { K, cfgBool } from '../config';

let names: Promise<string[]> | null = null;
let override: string[] | null = null;

export async function currentBrowserTemplates(): Promise<string[]> {
  if (override) return override;
  if (!cfgBool(K.BROWSERS_ENABLED)) return [];
  return (names ??= import('./image')
    .then((m) => Object.values(m.BROWSER_KINDS).map((k) => k.template))
    .catch((e) => { names = null; console.warn(`[browsers] current template names not read: ${(e as Error)?.message ?? e}`); return []; }));
}

/** Tests: these names instead of the image's, whatever the flag; null goes back to the real ones.
 *  Int files share one database and run in parallel, so a fixture never takes a real template
 *  name (a ready global row under one would serve another file's creates). */
export function __setCurrentBrowserTemplatesForTest(v: string[] | null): void { override = v; }
