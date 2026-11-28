'use client';

// The dashboard's code block, built like the landing's install snippet (app/_landing/install-code.tsx): a hairline
// header with language tabs (underlined when selected; a tab never changes weight) and Copy on the right, then the
// code, highlighted by Shiki with the landing's palette.
//
// Shiki runs in the browser here (the dashboard is a client SPA): the JavaScript regex engine, no WASM, and only the
// grammars the dashboard shows (python, typescript, bash). It is imported on first use, so a page without a code
// block never fetches it. Until it lands, and if it fails, the code shows as plain text in the same box.
//
//   <CodeTabs tabs={[{ id: 'py', label: 'Python', lang: 'python', code }]} />   one tab: the label, no switching
//   <CodeTabs tabs={[...]} value={id} onValueChange={setId} />                   controlled (the page keeps the choice)
//
// Styles: ui.css (.ui-codetabs*). Token colours are CSS vars, so they follow the light and dark themes.

import { Check, CopySimple } from '@phosphor-icons/react';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './cx';

export type CodeLang = 'python' | 'typescript' | 'bash';
export interface CodeTab { id: string; label: string; lang: CodeLang; code: string; icon?: ReactNode }

/* ── highlighter ──────────────────────────────────────────────────────────── */

// The landing palette (highlight.ts) with each colour standing for a CSS var; the hex is rewritten after rendering.
const THEME = {
  name: 'platinum-ui',
  type: 'dark' as const,
  fg: '#000001',
  bg: 'transparent',
  settings: [
    { settings: { foreground: '#000001' } },
    { scope: ['comment'], settings: { foreground: '#000004' } },
    { scope: ['string.quoted', 'string.template'], settings: { foreground: '#000003' } },
    { scope: ['constant.numeric', 'constant.language'], settings: { foreground: '#000003' } },
    { scope: ['keyword', 'storage', 'storage.type'], settings: { foreground: '#000002' } },
    { scope: ['entity.name.command'], settings: { foreground: '#000002' } },
    { scope: ['entity.name.type', 'entity.name.class', 'support.class', 'entity.name.function', 'support.function'], settings: { foreground: '#000002' } },
    { scope: ['string.unquoted.argument', 'variable.parameter'], settings: { foreground: '#000005' } },
    { scope: ['constant.other.option', 'punctuation', 'meta.brace'], settings: { foreground: '#000004' } },
    { scope: ['support.type.property-name'], settings: { foreground: '#000005' } },
  ],
};
const TO_VAR: [RegExp, string][] = [
  [/#000001/gi, 'var(--ui-code-fg)'],
  [/#000002/gi, 'var(--ui-code-kw)'],
  [/#000003/gi, 'var(--ui-code-str)'],
  [/#000004/gi, 'var(--ui-code-dim)'],
  [/#000005/gi, 'var(--ui-code-arg)'],
];

type Highlight = (code: string, lang: CodeLang) => string;
let loading: Promise<Highlight> | null = null;
function loadHighlighter(): Promise<Highlight> {
  return (loading ??= (async () => {
    const [{ createHighlighterCore }, { createJavaScriptRegexEngine }] = await Promise.all([
      import('shiki/core'), import('shiki/engine/javascript'),
    ]);
    const hl = await createHighlighterCore({
      themes: [THEME],
      langs: [import('shiki/langs/python.mjs'), import('shiki/langs/typescript.mjs'), import('shiki/langs/bash.mjs')],
      engine: createJavaScriptRegexEngine(),
    });
    return (code, lang) => {
      let html = hl.codeToHtml(code, { lang, theme: THEME.name, structure: 'inline' });
      for (const [hex, v] of TO_VAR) html = html.replace(hex, v);
      return html;
    };
  })());
}

/** The highlighted HTML for `code`, or null until (or unless) the highlighter loads. */
function useHighlighted(code: string, lang: CodeLang): string | null {
  const [out, setOut] = useState<{ key: string; html: string } | null>(null);
  const key = lang + '\0' + code;
  useEffect(() => {
    let live = true;
    loadHighlighter().then(hl => { if (live) setOut({ key, html: hl(code, lang) }); }).catch(() => {});
    return () => { live = false; };
  }, [code, key, lang]);
  return out?.key === key ? out.html : null;
}

/* ── component ────────────────────────────────────────────────────────────── */

export function CodeTabs({ tabs, value, onValueChange, label, className }: {
  tabs: CodeTab[];
  value?: string;
  onValueChange?: (id: string) => void;
  /** Names the tab list for assistive tech, e.g. "Code language". */
  label?: string;
  className?: string;
}) {
  const [own, setOwn] = useState(tabs[0]?.id);
  const current = tabs.find(t => t.id === (value ?? own)) ?? tabs[0];
  const select = (id: string) => { if (value === undefined) setOwn(id); onValueChange?.(id); };
  const html = useHighlighted(current.code, current.lang);
  const base = useId();
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});

  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => { setCopied(false); }, [current.id]);
  const copy = async () => {
    try { await navigator.clipboard.writeText(current.code); } catch { return; }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };

  // Arrow keys move between tabs (roving tabindex), as in the WAI-ARIA tabs pattern.
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    const i = tabs.findIndex(t => t.id === current.id);
    const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i - 1 + tabs.length) % tabs.length
      : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    select(tabs[next].id);
    refs.current[tabs[next].id]?.focus();
  };

  const many = tabs.length > 1;
  const panelId = `${base}-panel`;
  return (
    <div className={cx('ui-codetabs', className)}>
      <div className="ui-codetabs-head">
        {many ? (
          <div role="tablist" aria-label={label} className="ui-codetabs-list">
            {tabs.map(t => (
              <button key={t.id} ref={el => { refs.current[t.id] = el; }} type="button" role="tab"
                id={`${base}-${t.id}`} aria-selected={t.id === current.id} aria-controls={panelId}
                tabIndex={t.id === current.id ? 0 : -1} className="ui-codetabs-tab"
                onClick={() => select(t.id)} onKeyDown={onKeyDown}>
                {t.icon}{t.label}
              </button>
            ))}
          </div>
        ) : (
          <span className="ui-codetabs-tab" data-static="">{current.icon}{current.label}</span>
        )}
        <button type="button" className="ui-codetabs-copy" onClick={copy} data-copied={copied || undefined}
          aria-label={copied ? 'Copied' : `Copy ${current.label} code`}>
          {copied ? <Check size={14} aria-hidden /> : <CopySimple size={14} aria-hidden />}
          <span aria-hidden>{copied ? 'Copied' : 'Copy'}</span>
        </button>
        <span className="ui-sr" aria-live="polite">{copied ? 'Copied to clipboard' : ''}</span>
      </div>
      <pre id={panelId} role={many ? 'tabpanel' : undefined} aria-labelledby={many ? `${base}-${current.id}` : undefined}
        aria-label={many ? undefined : `${current.label} code`} tabIndex={0} className="ui-codetabs-code">
        {html !== null
          ? <code dangerouslySetInnerHTML={{ __html: html }} />
          : <code>{current.code}</code>}
      </pre>
    </div>
  );
}
