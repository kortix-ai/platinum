'use client';

// Tweaks: a small fixed panel for evaluating the logo and the type live. It
// writes html[data-tw-logo|data-tw-font] (CSS in globals.css
// does the switching) and remembers the choice per browser. An evaluation
// aid: remove it once the logo and type are final.

import { useEffect, useState } from 'react';

const GROUPS = [
  { key: 'logo', label: 'Logo', options: [['unbounded', 'Unbounded'], ['syncopate', 'Syncopate'], ['drawn', 'Drawn'], ['jbm', 'JetBrains (v1)'], ['michroma', 'Michroma']] },
  { key: 'font', label: 'Type', options: [['geist', 'Geist + Plex Mono'], ['jbm', 'JetBrains Mono'], ['inter', 'Inter + JetBrains (v1)'], ['plex', 'IBM Plex'], ['geist-mono', 'Geist + Geist Mono']] },
] as const;

type Key = (typeof GROUPS)[number]['key'];
type State = Record<Key, string>;
const DEFAULTS: State = { logo: 'unbounded', font: 'geist' };
const STORE = 'pt-tweaks';

function apply(s: State) {
  const el = document.documentElement;
  (Object.keys(s) as Key[]).forEach((k) => {
    if (s[k] === DEFAULTS[k]) el.removeAttribute(`data-tw-${k}`);
    else el.setAttribute(`data-tw-${k}`, s[k]);
  });
}

export default function Tweaks() {
  const [open, setOpen] = useState(false);
  const [s, setS] = useState<State>(DEFAULTS);

  useEffect(() => {
    let saved: State = DEFAULTS;
    try { saved = { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE) || '{}') }; } catch { /* blocked storage: defaults */ }
    setS(saved);
    apply(saved);
  }, []);

  const set = (k: Key, v: string) => {
    const next = { ...s, [k]: v };
    setS(next);
    apply(next);
    try { localStorage.setItem(STORE, JSON.stringify(next)); } catch { /* not remembered */ }
  };

  return (
    <div className="tw" data-open={open ? '1' : '0'}>
      {open && (
        <div className="tw-panel" role="dialog" aria-label="Tweaks">
          {GROUPS.map((g) => (
            <div key={g.key} className="tw-group">
              <div className="tw-k">{g.label}</div>
              <div className="tw-opts">
                {g.options.map(([v, l]) => (
                  <button key={v} type="button" data-on={s[g.key] === v ? '1' : '0'} onClick={() => set(g.key, v)}>{l}</button>
                ))}
              </div>
            </div>
          ))}
          <button type="button" className="tw-reset" onClick={() => { (Object.keys(DEFAULTS) as Key[]).forEach((k) => set(k, DEFAULTS[k])); setS(DEFAULTS); apply(DEFAULTS); try { localStorage.removeItem(STORE); } catch { /* ignore */ } }}>Reset</button>
        </div>
      )}
      <button type="button" className="tw-chip" aria-expanded={open} onClick={() => setOpen((o) => !o)}>Tweaks {open ? '−' : '+'}</button>
      <style>{`
        .tw { position: fixed; right: 16px; bottom: 16px; z-index: 80; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; font-family: var(--font-plex-mono), var(--font-jetbrains), ui-monospace, monospace; }
        .tw-chip { height: 30px; padding: 0 12px; background: rgba(17,17,20,.92); color: #e8e8ec; border: 1px solid #34343b; font: inherit; font-size: 11px; letter-spacing: .14em; text-transform: uppercase; cursor: pointer; backdrop-filter: blur(8px); }
        .tw-panel { width: min(340px, calc(100vw - 32px)); padding: 14px; background: rgba(13,13,16,.96); border: 1px solid #34343b; backdrop-filter: blur(10px); display: grid; gap: 14px; }
        .tw-k { font-size: 10px; letter-spacing: .16em; text-transform: uppercase; color: #86868d; margin-bottom: 8px; }
        .tw-opts { display: flex; flex-wrap: wrap; gap: 4px; }
        .tw-opts button, .tw-reset { padding: 6px 8px; background: transparent; border: 1px solid #2c2c33; color: #c8c8ce; font: inherit; font-size: 11px; cursor: pointer; }
        .tw-opts button[data-on='1'] { background: #f4f4f7; color: #0b0b0d; border-color: #f4f4f7; }
        .tw-reset { justify-self: start; color: #86868d; }
      `}</style>
    </div>
  );
}
