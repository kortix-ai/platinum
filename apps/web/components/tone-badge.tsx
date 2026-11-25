'use client';

// A status word drawn as the shared Badge (components/ui/feedback.tsx). Callers still pass the colour class their
// state helper returns (stateBadgeClass, b-run, border-emerald-700 text-emerald-400 …); this reads the tone off it,
// so every status in the product lands on the same square badge.

import type { ReactNode } from 'react';
import { Badge, type Tone } from '@/components/ui/feedback';

export function toneOf(cls = ''): Tone {
  if (/\b(b-err|(?:border|text)-(?:red|rose)-)/.test(cls)) return 'danger';
  if (/\b(b-stop|(?:border|text)-(?:amber|yellow|orange)-)/.test(cls)) return 'warn';
  if (/\b(b-run|(?:border|text)-(?:emerald|green)-)/.test(cls)) return 'ok';
  if (/\b(b-arch|(?:border|text)-(?:sky|blue|violet|indigo|cyan|brand)-)/.test(cls)) return 'info';
  return 'neutral';
}

// Layout classes survive (margins, cursor, mono); the old colour, border and type classes are dropped.
const KEEP = /^(-?m[trblxy]?-|cursor-|font-mono$|inline-flex$|items-|gap-|transition)/;

export function ToneBadge({ cls = '', className, children, ...rest }: {
  cls?: string; className?: string; children?: ReactNode; title?: string; onClick?: (e: any) => void; style?: any; [k: string]: any;
}) {
  const keep = cls.split(/\s+/).filter(c => KEEP.test(c)).join(' ');
  return <Badge tone={toneOf(cls)} className={[keep, className].filter(Boolean).join(' ')} {...rest}>{children}</Badge>;
}
