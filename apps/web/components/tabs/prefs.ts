'use client';

// Workspace preferences — terminal font size + theme. Persisted in localStorage
// (per-browser for now); a tiny pub-sub so open terminals restyle live.

import { useEffect, useState } from 'react';

export type ThemeName = 'platinum' | 'green' | 'amber' | 'light';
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

// xterm themes. Sharp, monochrome-leaning; ANSI kept legible across all.
export const XTERM_THEMES: Record<ThemeName, any> = {
  platinum: { background: '#0a0a0c', foreground: '#e8e8ec', cursor: '#e8e8ec', cursorAccent: '#0a0a0c', selectionBackground: '#3f3f46', black: '#18181b', brightBlack: '#52525b', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#a78bfa', cyan: '#22d3ee', white: '#d4d4d8', brightWhite: '#fafafa' },
  green:    { background: '#050705', foreground: '#4ade80', cursor: '#4ade80', cursorAccent: '#050705', selectionBackground: '#14532d', red: '#f87171', green: '#4ade80', yellow: '#a3e635', blue: '#60a5fa', magenta: '#a78bfa', cyan: '#2dd4bf', white: '#bbf7d0', brightWhite: '#dcfce7' },
  amber:    { background: '#0a0700', foreground: '#fbbf24', cursor: '#fbbf24', cursorAccent: '#0a0700', selectionBackground: '#78350f', red: '#f87171', green: '#a3e635', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#f0abfc', cyan: '#22d3ee', white: '#fde68a', brightWhite: '#fef3c7' },
  light:    { background: '#f7f7f8', foreground: '#18181b', cursor: '#18181b', cursorAccent: '#f7f7f8', selectionBackground: '#d4d4d8', black: '#18181b', brightBlack: '#52525b', red: '#dc2626', green: '#16a34a', yellow: '#b45309', blue: '#2563eb', magenta: '#7c3aed', cyan: '#0891b2', white: '#3f3f46', brightWhite: '#18181b' },
};

export const THEME_LABELS: Record<ThemeName, string> = { platinum: 'Platinum', green: 'Green', amber: 'Amber', light: 'Light' };
export const THEME_SWATCH: Record<ThemeName, string> = { platinum: '#e8e8ec', green: '#4ade80', amber: '#fbbf24', light: '#f7f7f8' };
export const THEMES: ThemeName[] = ['platinum', 'green', 'amber', 'light'];
