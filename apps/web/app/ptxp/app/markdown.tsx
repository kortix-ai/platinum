// A small, safe Markdown view for the Desktop preview and the docs (../docs):
// headings, paragraphs, lists, quotes, fenced code, rules, pipe tables, and
// inline code / bold / italic / links.
// React elements only (no HTML injection), so a README from anywhere renders
// without trusting it. Not CommonMark; enough to read a note.

import React from 'react';

function inline(text: string, key: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|(?<![A-Za-z0-9])_[^_\s][^_]*_(?![A-Za-z0-9]))|(\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0, m: RegExpExecArray | null, i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0], k = `${key}-${i++}`;
    if (m[1]) out.push(<code key={k} className="bg-[var(--x-sunk)] px-1 text-[0.92em] text-[var(--x-fg)]">{t.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k} className="font-medium text-[var(--x-fg)]">{t.slice(2, -2)}</strong>);
    else if (m[3]) out.push(<em key={k}>{t.slice(1, -1)}</em>);
    else {
      const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(t)!;
      const href = /^(https?:|mailto:|#|\/)/i.test(lm[2]) ? lm[2] : undefined; // no javascript: and friends
      // A path on this site opens in place; anything else in a new tab.
      const away = href && !/^(#|\/(?!\/))/.test(href) ? { target: '_blank', rel: 'noopener noreferrer' } : {};
      out.push(href ? <a key={k} href={href} {...away} className="underline decoration-[var(--x-line)] underline-offset-2 hover:text-[var(--x-fg)]">{inline(lm[1], k)}</a> : lm[1]);
    }
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0, n = 0;
  while (i < lines.length) {
    const line = lines[i];
    const k = `b${n++}`;
    if (/^```/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      blocks.push(<pre key={k} className="my-3 overflow-x-auto border border-[var(--x-line)] bg-[var(--x-sunk)] p-3 text-[12px] leading-[1.55] text-[var(--x-dim)]">{body.join('\n')}</pre>);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      const lvl = h[1].length;
      const size = lvl === 1 ? 'text-[22px] mt-2' : lvl === 2 ? 'text-[17px] mt-6' : 'text-[14px] mt-5';
      blocks.push(<div key={k} role="heading" aria-level={lvl} className={`${size} mb-2 font-light tracking-tight text-[var(--x-fg)]`}>{inline(h[2], k)}</div>);
      i++; continue;
    }
    // A pipe table: a header row, a |---| row, then rows.
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
      blocks.push(
        <div key={k} className="my-3 overflow-x-auto">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead><tr>{head.map((c, j) => <th key={j} className="border-b border-[var(--x-line)] py-1.5 pr-4 font-normal text-[var(--x-mut)]">{inline(c, `${k}-h${j}`)}</th>)}</tr></thead>
            <tbody>{rows.map((r, ri) => <tr key={ri}>{r.map((c, j) => <td key={j} className="border-b border-[var(--x-line)] py-1.5 pr-4 align-top">{inline(c, `${k}-${ri}-${j}`)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) { blocks.push(<hr key={k} className="my-5 border-[var(--x-line)]" />); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ''));
      blocks.push(<blockquote key={k} className="my-3 border-l-2 border-[var(--x-line)] pl-3 text-[var(--x-mut)]">{inline(body.join(' '), k)}</blockquote>);
      continue;
    }
    const li = /^\s*([-*+]|\d+[.)])\s+/;
    if (li.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items: string[] = [];
      for (; i < lines.length && li.test(lines[i]); i++) items.push(lines[i].replace(li, ''));
      const L = ordered ? 'ol' : 'ul';
      blocks.push(<L key={k} className={`my-2 space-y-1 pl-5 ${ordered ? 'list-decimal' : 'list-disc'} marker:text-[var(--x-mut)]`}>{items.map((t, j) => <li key={j}>{inline(t.replace(/^\[( |x)\]\s*/i, (_m, c) => (c.trim() ? '☑ ' : '☐ ')), `${k}-${j}`)}</li>)}</L>);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const para: string[] = [];
    for (; i < lines.length && lines[i].trim() && !/^(#{1,6}\s|```|\s*>|\s*([-*+]|\d+[.)])\s)/.test(lines[i]); i++) para.push(lines[i]);
    if (!para.length) { para.push(line); i++; } // never stall on a line no rule claims
    blocks.push(<p key={k} className="my-2">{inline(para.join(' '), k)}</p>);
  }
  return <div className="text-[13px] leading-[1.7] text-[var(--x-dim)]">{blocks}</div>;
}
