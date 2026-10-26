'use client';

// The few building blocks the articles are written with: an "In short" box,
// a section heading the table of contents can track, a labelled code block
// with a copy button, a callout and a figure frame. Plain components, no MDX.

import { useState } from 'react';

export function Short({ items }: { items: React.ReactNode[] }) {
  return (
    <div className="short">
      <b>In short</b>
      <ul>{items.map((it, i) => <li key={i}>{it}</li>)}</ul>
    </div>
  );
}

export function H2({ id, children }: { id: string; children: React.ReactNode }) {
  return <h2 id={id} data-sec>{children}</h2>;
}

export function Code({ label, lang, children }: { label?: string; lang?: string; children: string }) {
  const text = children.replace(/^\n/, '').replace(/\n\s*$/, '');
  const [done, setDone] = useState(false);
  const copy = () => {
    navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1400); }, () => {});
  };
  return (
    <pre>
      <span className="lbl">
        <span>{label ?? ''}</span>
        <span className="lbl-r">{lang}<button type="button" className="cp" onClick={copy} aria-label="Copy">{done ? 'Copied' : 'Copy'}</button></span>
      </span>
      <code>{text}</code>
    </pre>
  );
}

export function Call({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="call"><b>{title}</b>{children}</div>;
}

export function Fig({ caption, children }: { caption: string; children: React.ReactNode }) {
  return (
    <figure>
      <div className="figbox">{children}</div>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

/** Shared SVG text style for the hairline diagrams. */
export const T = { fill: '#a3a3ab', fontSize: 11, fontFamily: 'var(--font-plex-mono), monospace' } as const;
export const TB = { ...T, fill: '#f4f4f7' } as const;
/** Hairline and accent strokes for the diagrams. */
export const LINE = '#34343b';
