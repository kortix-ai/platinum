// The live view's tab model, kept free of React and sockets so it can be tested.
//
// CDP emits no event when a client brings a tab to front, so the agent's tab is
// inferred: it is the tab with the newest activity. Activity is a tab opening,
// its URL or title changing, or another client attaching to it. A tab that was
// already open when the view connected is dated by its page's navigation start
// (performance.timeOrigin), probed once on connect.

export type TargetInfo = { targetId: string; type: string; title?: string; url?: string; attached?: boolean };
/** `by: 'person'`: opened from the live view (its tab strip or address bar), never the agent's tab. */
export type Tab = { id: string; title: string; url: string; t: number; attached: boolean; by?: 'person' };
export type Kind = 'open' | 'nav' | 'title' | 'close';
export type Entry = { kind: Kind; text: string; host: string; at: number | null };

/** Chromium's New Tab page: a headful browser's first tab, and where Chrome's own "new tab" goes. The live
 *  view lists it as a tab and shows it as an empty New Tab (it never shows Chromium's own pages: the API's
 *  live scopes refuse a session on one), with the address bar ready (BrowserView.tsx NewTabSurface). */
export const isNewTabPage = (u: string | null | undefined): boolean => /^chrome:\/\/(newtab|new-tab-page)\/?$/i.test(u || '');

/** A tab with nothing on it, shown as an empty New Tab with the address bar ready: Chromium's New Tab page
 *  (older browsers' first tab), or a blank page with no title (a new tab, and since #3968 a browser's first
 *  page, start on a committed about:blank). A blank page with a title has content (Playwright's setContent
 *  keeps the URL at about:blank): it is shown as the page it is. */
export const isEmptyTab = (t: { url?: string; title?: string } | null | undefined): boolean =>
  !!t && (isNewTabPage(t.url) || (t.url === 'about:blank' && (!t.title || t.title === 'about:blank')));

/** A tab of the browser's: a page, but none of Chromium's own pages other than the New Tab page. */
export const isPage = (t: TargetInfo | null | undefined): t is TargetInfo =>
  !!t && t.type === 'page' && (isNewTabPage(t.url) || !/^(chrome|chrome-extension|devtools|chrome-untrusted):/.test(t.url || ''));

const isWeb = (u: string) => /^https?:\/\//i.test(u);

/** Host of a web URL; any other URL (about:blank, data:, file:) whole. */
export const hostOf = (u: string): string => {
  if (!u) return '';
  if (!isWeb(u)) return u;
  try { return new URL(u).host || u; } catch { return u; }
};

/** host + path + query for a web URL; any other URL once, as it is. */
export const urlLabel = (u: string): string => {
  if (!u) return '';
  if (!isWeb(u)) return u;
  try {
    const x = new URL(u);
    return x.host + (x.pathname === '/' && !x.search ? '' : x.pathname + x.search);
  } catch { return u; }
};

const blank = (u: string) => !u || u === 'about:blank';

/** What a tab is called: its title, else its host, else "New tab" (a blank tab, or the New Tab page). */
export const tabName = (t: { title?: string; url?: string }): string => {
  const url = t.url || '';
  if (t.title && t.title !== url && !(blank(url) && t.title === 'about:blank')) return t.title;
  return blank(url) || isNewTabPage(url) ? 'New tab' : hostOf(url);
};

const toTab = (t: TargetInfo, at: number): Tab =>
  ({ id: t.targetId, title: t.title || '', url: t.url || '', t: at, attached: !!t.attached });

/** The tab the agent is on: the newest activity; on a tie, the latest listed. */
export function agentOf(tabs: Iterable<Tab>): Tab | null {
  let best: Tab | null = null;
  for (const t of tabs) if (t.by !== 'person' && (!best || t.t >= best.t)) best = t;
  return best;
}

/** One "open" line per page already there when the view connects. */
export function seedEntries(tabs: Iterable<Tab>): Entry[] {
  const rows = Array.from(tabs).map((t): Entry => ({
    kind: 'open', text: 'open: ' + tabName(t), host: blank(t.url) || !isWeb(t.url) ? '' : hostOf(t.url), at: t.t > 0 ? t.t : null,
  }));
  // Newest first, matching the live list; undated ones keep their order at the end.
  return rows.map((r, i) => [r, i] as const)
    .sort((a, b) => (b[0].at ?? -1) - (a[0].at ?? -1) || a[1] - b[1])
    .map(([r]) => r);
}

/**
 * Applies one browser-level Target.* event to the tab map. Returns the activity
 * line it makes, or null. `own` names the targets this view attaches to itself,
 * whose attach is not the agent's doing.
 */
export function applyEvent(
  tabs: Map<string, Tab>, method: string, params: any, now: number, own: ReadonlySet<string> = new Set(),
): Entry | null {
  switch (method) {
    case 'Target.targetCreated': {
      const t = params?.targetInfo as TargetInfo;
      if (!isPage(t) || tabs.has(t.targetId)) return null;
      tabs.set(t.targetId, toTab(t, now));
      return { kind: 'open', text: 'opened ' + tabName(t), host: blank(t.url || '') || isNewTabPage(t.url) ? '' : hostOf(t.url || ''), at: now };
    }
    case 'Target.targetInfoChanged': {
      const t = params?.targetInfo as TargetInfo;
      const id = t?.targetId, cur = id ? tabs.get(id) : undefined;
      if (!cur) return null;
      // A closing tab turns into type "other" just before targetDestroyed: keep it so the close is logged.
      // A listed tab that moves to one of Chromium's own pages (chrome://newtab, an error page) stays,
      // with that URL: the live view says why it shows nothing there (browser-view.ts hiddenTab).
      if (t.type !== 'page') return null;
      const url = t.url || '', title = t.title || '';
      const moved = url !== cur.url && !blank(url);
      const titled = !moved && title !== cur.title && !!title && title !== url && title !== 'about:blank';
      const attachedNow = !!t.attached && !cur.attached && !own.has(t.targetId);
      const bumped = moved || titled || attachedNow;
      // Another client attaching to a tab the person opened makes it the agent's from then on.
      tabs.set(t.targetId, { ...cur, title, url, attached: !!t.attached, t: bumped ? now : cur.t, ...(attachedNow ? { by: undefined } : {}) });
      if (moved) return { kind: 'nav', text: 'went to ' + urlLabel(url), host: '', at: now };
      if (titled) return { kind: 'title', text: 'loaded ' + title, host: hostOf(url), at: now };
      return null;
    }
    case 'Target.targetDestroyed': {
      const cur = tabs.get(params?.targetId);
      if (!cur) return null;
      tabs.delete(params.targetId);
      return { kind: 'close', text: 'closed ' + tabName(cur), host: '', at: now };
    }
    default:
      return null;
  }
}

/** Adds a page known from Target.getTargets (or a pre-list targetCreated) without dating it. */
export function addKnown(tabs: Map<string, Tab>, t: TargetInfo): void {
  if (isPage(t) && !tabs.has(t.targetId)) tabs.set(t.targetId, toTab(t, 0));
}

/** "now", "42s", "5m", "3h", "2d" since `at`; "" when undated. */
export function ago(at: number | null, now: number): string {
  if (at == null) return '';
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 10) return 'now';
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  return Math.floor(s / 86400) + 'd';
}
