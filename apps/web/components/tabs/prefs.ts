'use client';

// Workspace preferences — chrome theme (light/dark), terminal color scheme, and font
// size. Persisted in localStorage (per-browser for now); a tiny pub-sub so open
// terminals restyle live. `theme` = the WORKSPACE chrome (light vs dark). `termScheme`
// = the TERMINAL color palette (Dracula, Nord, …) — independent, like an iTerm/VS Code
// profile: pick a dark terminal inside light chrome if you want.

import { useEffect, useState } from 'react';

export type ThemeName = 'platinum' | 'light';
export type SchemeName =
  | 'platinum' | 'dracula' | 'tokyonight' | 'nord' | 'gruvbox' | 'onedark' | 'solarized' | 'solarizedlight';
export type Prefs = { fontSize: number; theme: ThemeName; termScheme: SchemeName; enhancedShell: boolean };

const DEFAULT: Prefs = { fontSize: 13, theme: 'platinum', termScheme: 'platinum', enhancedShell: false };
const KEY = 'pt.tabs.prefs';
export const FONT_MIN = 10, FONT_MAX = 20;

let cache: Prefs | null = null;
const listeners = new Set<(p: Prefs) => void>();

export function getPrefs(): Prefs {
  if (cache) return cache;
  if (typeof window === 'undefined') return DEFAULT;
  try { cache = { ...DEFAULT, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { cache = DEFAULT; }
  return cache!;
}
export function setPrefs(p: Partial<Prefs>) {
  const next = { ...getPrefs(), ...p };
  next.fontSize = Math.min(FONT_MAX, Math.max(FONT_MIN, next.fontSize));
  cache = next;
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
  listeners.forEach((l) => l(next));
}
export function usePrefs(): Prefs {
  const [p, setP] = useState<Prefs>(getPrefs);
  useEffect(() => { const l = (x: Prefs) => setP(x); listeners.add(l); return () => { listeners.delete(l); }; }, []);
  return p;
}

// ── terminal color schemes (xterm palettes) ──────────────────────────────────
// Full 16-colour palettes for the recognizable syntax schemes. Each is self-contained
// (its own bg/fg), so the terminal looks the same regardless of the chrome theme.
export const XTERM_SCHEMES: Record<SchemeName, any> = {
  platinum:      { background: '#0a0a0c', foreground: '#e8e8ec', cursor: '#e8e8ec', cursorAccent: '#0a0a0c', selectionBackground: '#3f3f46', black: '#18181b', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#a78bfa', cyan: '#22d3ee', white: '#d4d4d8', brightBlack: '#52525b', brightRed: '#fca5a5', brightGreen: '#6ee7b7', brightYellow: '#fcd34d', brightBlue: '#93c5fd', brightMagenta: '#c4b5fd', brightCyan: '#67e8f9', brightWhite: '#fafafa' },
  dracula:       { background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36', selectionBackground: '#44475a', black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2', brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5', brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff' },
  tokyonight:    { background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26', selectionBackground: '#33467c', black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6', brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68', brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5' },
  nord:          { background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440', selectionBackground: '#434c5e', black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0', brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b', brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4' },
  gruvbox:       { background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828', selectionBackground: '#504945', black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984', brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f', brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2' },
  onedark:       { background: '#282c34', foreground: '#abb2bf', cursor: '#abb2bf', cursorAccent: '#282c34', selectionBackground: '#3e4451', black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf', brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b', brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#ffffff' },
  solarized:     { background: '#002b36', foreground: '#93a1a1', cursor: '#93a1a1', cursorAccent: '#002b36', selectionBackground: '#073642', black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5', brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83', brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3' },
  solarizedlight:{ background: '#fdf6e3', foreground: '#586e75', cursor: '#586e75', cursorAccent: '#fdf6e3', selectionBackground: '#eee8d5', black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5', brightBlack: '#002b36', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83', brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3' },
};
export const SCHEME_LABELS: Record<SchemeName, string> = {
  platinum: 'Platinum', dracula: 'Dracula', tokyonight: 'Tokyo Night', nord: 'Nord',
  gruvbox: 'Gruvbox', onedark: 'One Dark', solarized: 'Solarized', solarizedlight: 'Solarized Light',
};
export const SCHEMES: SchemeName[] = ['platinum', 'dracula', 'tokyonight', 'nord', 'gruvbox', 'onedark', 'solarized', 'solarizedlight'];

export const THEME_LABELS: Record<ThemeName, string> = { platinum: 'Platinum', light: 'Light' };
export const THEMES: ThemeName[] = ['platinum', 'light'];

// The WHOLE workspace chrome reads these vars off the root, so the theme changes
// everything — header, tab bar, panes.
export const THEME_VARS: Record<ThemeName, Record<string, string>> = {
  platinum: { '--tb-bg': '#0a0a0c', '--tb-panel': '#101013', '--tb-border': '#212126', '--tb-fg': '#e4e4e7', '--tb-dim': '#a1a1aa', '--tb-mut': '#6b6b72', '--tb-hover': 'rgba(255,255,255,0.06)', 'colorScheme': 'dark' },
  light:    { '--tb-bg': '#f6f6f7', '--tb-panel': '#ffffff', '--tb-border': '#e4e4e7', '--tb-fg': '#18181b', '--tb-dim': '#52525b', '--tb-mut': '#8a8a92', '--tb-hover': 'rgba(0,0,0,0.05)', 'colorScheme': 'light' },
};
