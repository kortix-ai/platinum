'use client';

// Workspace preferences — chrome theme (light/dark), terminal color scheme, and font
// size. Persisted in localStorage (per-browser for now); a tiny pub-sub so open
// terminals restyle live. `theme` = the WORKSPACE chrome (light vs dark). `termScheme`
// = the TERMINAL color palette (Dracula, Nord, …) — independent, like an iTerm/VS Code
// profile: pick a dark terminal inside light chrome if you want.

import { useEffect, useState } from 'react';

export type ThemeName = 'platinum' | 'light';
export type SchemeName =
  | 'platinum' | 'dracula' | 'tokyonight' | 'nord' | 'gruvbox' | 'onedark' | 'solarized';
export type Prefs = { fontSize: number; theme: ThemeName; termScheme: SchemeName };

// NOTE: no `enhancedShell` knob. It used to be a pref, its toggle was removed, and
// getPrefs() merges STORED over DEFAULT — so anyone whose browser had stored
// `false` was stuck with a plain bash forever, with no UI to undo it. The
// enhanced shell is now unconditional.
const DEFAULT: Prefs = { fontSize: 13, theme: 'platinum', termScheme: 'platinum' };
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
// Each scheme is a FAMILY with a dark + light variant. Appearance (Platinum = dark /
// Light) picks the variant, so "Dracula" under Light appearance renders Dracula's light
// palette. Light variants use the official light editions (Alucard, Tokyo Night Day,
// Gruvbox Light, One Light, Solarized Light) where they exist.
export const XTERM_SCHEMES: Record<SchemeName, { dark: any; light: any }> = {
  platinum: {
    dark:  { background: '#0a0a0c', foreground: '#e8e8ec', cursor: '#e8e8ec', cursorAccent: '#0a0a0c', selectionBackground: '#3f3f46', black: '#18181b', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#a78bfa', cyan: '#22d3ee', white: '#d4d4d8', brightBlack: '#52525b', brightRed: '#fca5a5', brightGreen: '#6ee7b7', brightYellow: '#fcd34d', brightBlue: '#93c5fd', brightMagenta: '#c4b5fd', brightCyan: '#67e8f9', brightWhite: '#fafafa' },
    light: { background: '#ffffff', foreground: '#18181b', cursor: '#18181b', cursorAccent: '#ffffff', selectionBackground: '#d4d4d8', black: '#3f3f46', red: '#dc2626', green: '#16a34a', yellow: '#b45309', blue: '#2563eb', magenta: '#7c3aed', cyan: '#0891b2', white: '#52525b', brightBlack: '#71717a', brightRed: '#ef4444', brightGreen: '#22c55e', brightYellow: '#d97706', brightBlue: '#3b82f6', brightMagenta: '#8b5cf6', brightCyan: '#06b6d4', brightWhite: '#18181b' },
  },
  dracula: {
    dark:  { background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', cursorAccent: '#282a36', selectionBackground: '#44475a', black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9', magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2', brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5', brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff' },
    light: { background: '#fffbeb', foreground: '#1f1f1f', cursor: '#1f1f1f', cursorAccent: '#fffbeb', selectionBackground: '#cfcfde', black: '#1f1f1f', red: '#cb3a2a', green: '#14710a', yellow: '#846e15', blue: '#644ac9', magenta: '#a3144d', cyan: '#036a96', white: '#655f6d', brightBlack: '#6c664b', brightRed: '#cb3a2a', brightGreen: '#14710a', brightYellow: '#846e15', brightBlue: '#644ac9', brightMagenta: '#a3144d', brightCyan: '#036a96', brightWhite: '#1f1f1f' },
  },
  tokyonight: {
    dark:  { background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', cursorAccent: '#1a1b26', selectionBackground: '#33467c', black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7', magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6', brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68', brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5' },
    light: { background: '#e1e2e7', foreground: '#3760bf', cursor: '#3760bf', cursorAccent: '#e1e2e7', selectionBackground: '#c4c8da', black: '#b4b5b9', red: '#f52a65', green: '#587539', yellow: '#8c6c3e', blue: '#2e7de9', magenta: '#9854f1', cyan: '#007197', white: '#6172b0', brightBlack: '#a1a6c5', brightRed: '#f52a65', brightGreen: '#587539', brightYellow: '#8c6c3e', brightBlue: '#2e7de9', brightMagenta: '#9854f1', brightCyan: '#007197', brightWhite: '#3760bf' },
  },
  nord: {
    dark:  { background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', cursorAccent: '#2e3440', selectionBackground: '#434c5e', black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1', magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0', brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b', brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4' },
    light: { background: '#eceff4', foreground: '#2e3440', cursor: '#2e3440', cursorAccent: '#eceff4', selectionBackground: '#d8dee9', black: '#4c566a', red: '#99324b', green: '#5e8a52', yellow: '#a5843a', blue: '#5e81ac', magenta: '#8a5f8a', cyan: '#3d7d8a', white: '#2e3440', brightBlack: '#7b88a1', brightRed: '#b04858', brightGreen: '#6a9955', brightYellow: '#b58900', brightBlue: '#5e81ac', brightMagenta: '#9d7495', brightCyan: '#3d7d8a', brightWhite: '#2e3440' },
  },
  gruvbox: {
    dark:  { background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', cursorAccent: '#282828', selectionBackground: '#504945', black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#a89984', brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f', brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2' },
    light: { background: '#fbf1c7', foreground: '#3c3836', cursor: '#3c3836', cursorAccent: '#fbf1c7', selectionBackground: '#ebdbb2', black: '#fbf1c7', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588', magenta: '#b16286', cyan: '#689d6a', white: '#7c6f64', brightBlack: '#928374', brightRed: '#9d0006', brightGreen: '#79740e', brightYellow: '#b57614', brightBlue: '#076678', brightMagenta: '#8f3f71', brightCyan: '#427b58', brightWhite: '#3c3836' },
  },
  onedark: {
    dark:  { background: '#282c34', foreground: '#abb2bf', cursor: '#abb2bf', cursorAccent: '#282c34', selectionBackground: '#3e4451', black: '#282c34', red: '#e06c75', green: '#98c379', yellow: '#e5c07b', blue: '#61afef', magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf', brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b', brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#ffffff' },
    light: { background: '#fafafa', foreground: '#383a42', cursor: '#383a42', cursorAccent: '#fafafa', selectionBackground: '#e5e5e6', black: '#383a42', red: '#e45649', green: '#50a14f', yellow: '#c18401', blue: '#4078f2', magenta: '#a626a4', cyan: '#0184bc', white: '#a0a1a7', brightBlack: '#a0a1a7', brightRed: '#e45649', brightGreen: '#50a14f', brightYellow: '#c18401', brightBlue: '#4078f2', brightMagenta: '#a626a4', brightCyan: '#0184bc', brightWhite: '#383a42' },
  },
  solarized: {
    dark:  { background: '#002b36', foreground: '#93a1a1', cursor: '#93a1a1', cursorAccent: '#002b36', selectionBackground: '#073642', black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5', brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83', brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3' },
    light: { background: '#fdf6e3', foreground: '#586e75', cursor: '#586e75', cursorAccent: '#fdf6e3', selectionBackground: '#eee8d5', black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2', magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5', brightBlack: '#002b36', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83', brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3' },
  },
};
// Resolve a scheme + appearance to the concrete xterm palette.
export function xtermTheme(scheme: SchemeName, theme: ThemeName): any {
  return (XTERM_SCHEMES[scheme] || XTERM_SCHEMES.platinum)[theme === 'light' ? 'light' : 'dark'];
}
export const SCHEME_LABELS: Record<SchemeName, string> = {
  platinum: 'Platinum', dracula: 'Dracula', tokyonight: 'Tokyo Night', nord: 'Nord',
  gruvbox: 'Gruvbox', onedark: 'One Dark', solarized: 'Solarized',
};
export const SCHEMES: SchemeName[] = ['platinum', 'dracula', 'tokyonight', 'nord', 'gruvbox', 'onedark', 'solarized'];

export const THEME_LABELS: Record<ThemeName, string> = { platinum: 'Platinum', light: 'Light' };
export const THEMES: ThemeName[] = ['platinum', 'light'];

// The WHOLE workspace chrome reads these vars off the root, so the theme changes
// everything — header, tab bar, panes.
export const THEME_VARS: Record<ThemeName, Record<string, string>> = {
  platinum: { '--tb-bg': '#0a0a0c', '--tb-panel': '#101013', '--tb-border': '#212126', '--tb-fg': '#e4e4e7', '--tb-dim': '#a1a1aa', '--tb-mut': '#6b6b72', '--tb-hover': 'rgba(255,255,255,0.06)', 'colorScheme': 'dark' },
  light:    { '--tb-bg': '#f6f6f7', '--tb-panel': '#ffffff', '--tb-border': '#e4e4e7', '--tb-fg': '#18181b', '--tb-dim': '#52525b', '--tb-mut': '#8a8a92', '--tb-hover': 'rgba(0,0,0,0.05)', 'colorScheme': 'light' },
};
