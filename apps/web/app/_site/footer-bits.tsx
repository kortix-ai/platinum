'use client';

// The footer's two live pieces. FooterStatus reads the API's /status.json (same-origin proxy) and shows the real
// overall state; until it answers, or if it can't, it says only "Status" and claims nothing. ThemeSwitch is the
// site's light/dark choice as a two-button radio group: the same `pt-theme` key and `data-pt-theme` attribute as
// the landing's toggle. Dark is the default and there is no "system" option (apps/web/AGENTS.md: the site never
// follows prefers-color-scheme).

import { useEffect, useState } from 'react';
import { Moon, Sun } from '@phosphor-icons/react';

type Level = 'operational' | 'degraded' | 'partial_outage' | 'major_outage';
const WORDS: Record<Level, string> = {
  operational: 'All systems normal',
  degraded: 'Degraded performance',
  partial_outage: 'Partial outage',
  major_outage: 'Major outage',
};

export function FooterStatus({ href }: { href: string }) {
  const [level, setLevel] = useState<Level | null>(null);
  useEffect(() => {
    const ctl = new AbortController();
    fetch('/status.json', { signal: ctl.signal, cache: 'no-store' })
      .then((r) => r.json())
      .then((d: { overall?: string }) => { if (d.overall && d.overall in WORDS) setLevel(d.overall as Level); })
      .catch(() => { /* offline or blocked: keep the neutral label */ });
    return () => ctl.abort();
  }, []);
  return (
    <a href={href} className="pt-foot-status" data-level={level ?? undefined}>
      <span className="pt-foot-status-sq" aria-hidden />
      {level ? WORDS[level] : 'Status'}
    </a>
  );
}

const KEY = 'pt-theme';

export function ThemeSwitch() {
  const [light, setLight] = useState(false);
  useEffect(() => { setLight(document.documentElement.getAttribute('data-pt-theme') === 'light'); }, []);
  const pick = (next: boolean) => {
    setLight(next);
    if (next) document.documentElement.setAttribute('data-pt-theme', 'light');
    else document.documentElement.removeAttribute('data-pt-theme');
    try { localStorage.setItem(KEY, next ? 'light' : 'dark'); } catch { /* private mode */ }
  };
  return (
    <div className="pt-foot-theme" role="radiogroup" aria-label="Theme">
      <button type="button" role="radio" aria-checked={light} aria-label="Light" title="Light" onClick={() => pick(true)}>
        <Sun aria-hidden strokeWidth={1.5} />
      </button>
      <button type="button" role="radio" aria-checked={!light} aria-label="Dark" title="Dark" onClick={() => pick(false)}>
        <Moon aria-hidden strokeWidth={1.5} />
      </button>
    </div>
  );
}
