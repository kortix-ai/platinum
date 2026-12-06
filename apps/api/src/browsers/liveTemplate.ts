// The one test for a live browser template (browsers/liveImage.ts), kept free of imports so the
// sandboxes and templates routes can ask it: a GLOBAL template whose name has the live prefix. An
// org's own template of such a name is the org's, and is not one.

/** Every live template's name starts with this. None of the browser kinds' prefixes matches it
 *  (image.ts BROWSER_TEMPLATE_PREFIXES): a live template is never taken for a kind's previous one. */
export const LIVE_TEMPLATE_PREFIX = 'live-browser-';

export const isLiveBrowserTemplate = (t: { name?: string | null; orgId?: string | null }): boolean =>
  !t.orgId && String(t.name ?? '').startsWith(LIVE_TEMPLATE_PREFIX);
