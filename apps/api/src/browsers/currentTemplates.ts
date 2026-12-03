// The names of the current global browser templates, one per kind (image.ts BROWSER_KINDS).
// Every browser create starts from one, so platform upkeep treats them as always in use: the
// seed baker keeps their warm image on every host (seedBaker.ts statefulWarmEligible) and the
// never-used reaper leaves them alone (reconciler.ts reapNeverUsedTemplates), however long a
// region goes without a browser of that kind. A previous recipe is not current: it serves creates
// only while its successor builds, and ages out like any other template.
//
// Loaded on first use, so the modules that ask never import the browser image at load.
let names: Promise<string[]> | null = null;

export function currentBrowserTemplates(): Promise<string[]> {
  return (names ??= import('./image')
    .then((m) => Object.values(m.BROWSER_KINDS).map((k) => k.template))
    .catch((e) => { names = null; console.warn(`[browsers] current template names not read: ${(e as Error)?.message ?? e}`); return []; }));
}
