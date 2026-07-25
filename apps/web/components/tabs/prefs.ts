'use client';

// Workspace preferences — terminal font size + theme. Persisted in localStorage
// (per-browser for now); a tiny pub-sub so open terminals restyle live.

import { useEffect, useState } from 'react';

export type ThemeName = 'platinum' | 'light';
export type Prefs = { fontSize: number; theme: ThemeName };

const DEFAULT: Prefs = { fontSize: 13, theme: 'platinum' };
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

// xterm themes — Platinum (dark, default) and Light. Sharp, monochrome-leaning.
export const XTERM_THEMES: Record<ThemeName, any> = {
  platinum: { background: '#0a0a0c', foreground: '#e8e8ec', cursor: '#e8e8ec', cursorAccent: '#0a0a0c', selectionBackground: '#3f3f46', black: '#18181b', brightBlack: '#52525b', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#a78bfa', cyan: '#22d3ee', white: '#d4d4d8', brightWhite: '#fafafa' },
  light:    { background: '#ffffff', foreground: '#18181b', cursor: '#18181b', cursorAccent: '#ffffff', selectionBackground: '#d4d4d8', black: '#18181b', brightBlack: '#52525b', red: '#dc2626', green: '#16a34a', yellow: '#b45309', blue: '#2563eb', magenta: '#7c3aed', cyan: '#0891b2', white: '#3f3f46', brightWhite: '#18181b' },
};

export const THEME_LABELS: Record<ThemeName, string> = { platinum: 'Platinum', light: 'Light' };
export const THEMES: ThemeName[] = ['platinum', 'light'];

// The WHOLE workspace (chrome + terminal) reads these vars off the root, so the theme
// changes everything — not just the terminal.
export const THEME_VARS: Record<ThemeName, Record<string, string>> = {
  platinum: { '--tb-bg': '#0a0a0c', '--tb-panel': '#101013', '--tb-border': '#212126', '--tb-fg': '#e4e4e7', '--tb-dim': '#a1a1aa', '--tb-mut': '#6b6b72', '--tb-hover': 'rgba(255,255,255,0.06)', 'colorScheme': 'dark' },
  light:    { '--tb-bg': '#f6f6f7', '--tb-panel': '#ffffff', '--tb-border': '#e4e4e7', '--tb-fg': '#18181b', '--tb-dim': '#52525b', '--tb-mut': '#8a8a92', '--tb-hover': 'rgba(0,0,0,0.05)', 'colorScheme': 'light' },
};
