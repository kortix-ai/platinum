// Server-side Shiki highlighting for the landing's install snippets — real
// language grammars (bash / ts / python / json), rendered to HTML at request
// time in the server component, so the client bundle ships ZERO highlighter
// code. structure:'inline' emits bare token spans (no pre/code wrapper) that
// slot into the existing .pt-code frame.
//
// Theme = the landing palette: default pt-200, keywords/commands/classes
// pt-100 (bright), strings/numerics purple accent, args/JSON keys pt-300,
// flags/punctuation/comments dim. Keep in sync with landing.css --pt-* vars.

import { createHighlighter, type HighlighterGeneric, type BundledLanguage, type BundledTheme } from 'shiki';

const PLATINUM_THEME = {
  name: 'platinum',
  type: 'dark' as const,
  fg: '#e8e8ec',
  bg: 'transparent',
  settings: [
    { settings: { foreground: '#e8e8ec' } },
    { scope: ['comment'], settings: { foreground: '#86868d' } },
    { scope: ['string.quoted', 'string.template'], settings: { foreground: '#a78bfa' } },
    { scope: ['constant.numeric', 'constant.language'], settings: { foreground: '#a78bfa' } },
    { scope: ['keyword', 'storage', 'storage.type'], settings: { foreground: '#f4f4f7' } },
    { scope: ['entity.name.command'], settings: { foreground: '#f4f4f7' } },
    { scope: ['entity.name.type', 'entity.name.class', 'support.class', 'entity.name.function', 'support.function'], settings: { foreground: '#f4f4f7' } },
    { scope: ['string.unquoted.argument'], settings: { foreground: '#c8c8ce' } },
    { scope: ['variable.parameter'], settings: { foreground: '#c8c8ce' } },
    { scope: ['constant.other.option'], settings: { foreground: '#86868d' } },
    { scope: ['punctuation', 'meta.brace'], settings: { foreground: '#86868d' } },
    // after the string rules so JSON keys win over plain string coloring
    { scope: ['support.type.property-name'], settings: { foreground: '#c8c8ce' } },
  ],
};

const LANGS = ['bash', 'typescript', 'python', 'json', 'yaml'] as const;
export type SnippetLang = (typeof LANGS)[number];

let highlighter: Promise<HighlighterGeneric<BundledLanguage, BundledTheme>> | null = null;
const getHighlighter = () =>
  (highlighter ??= createHighlighter({
    themes: [PLATINUM_THEME],
    langs: [...LANGS],
  }) as Promise<HighlighterGeneric<BundledLanguage, BundledTheme>>);

// Shiki emits inline hex; rewrite to the --sh-* vars (landing.css) so the
// tokens follow the light/dark theme. Keep in sync with PLATINUM_THEME above.
const HEX_TO_VAR: [RegExp, string][] = [
  [/#E8E8EC/gi, 'var(--sh-fg)'],
  [/#F4F4F7/gi, 'var(--sh-kw)'],
  [/#A78BFA/gi, 'var(--sh-str)'],
  [/#C8C8CE/gi, 'var(--sh-arg)'],
  [/#86868D/gi, 'var(--sh-dim)'],
];

export async function highlight(code: string, lang: SnippetLang): Promise<string> {
  const h = await getHighlighter();
  let html = h.codeToHtml(code, { lang, theme: 'platinum', structure: 'inline' });
  for (const [hex, v] of HEX_TO_VAR) html = html.replace(hex, v);
  return html;
}
