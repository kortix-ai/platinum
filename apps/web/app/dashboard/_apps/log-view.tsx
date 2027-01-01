'use client';

// The log console, for a build and for a running app: it follows new lines, pauses when the reader scrolls up, finds
// text, and copies all of it. Lines are numbered; errors and warnings are tinted.

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, CopySimple, MagnifyingGlass, Pause, Play, X } from '@phosphor-icons/react';
import { Button } from '@/components/ui/button';
import { lineTone, logLines } from '@/lib/apps';

/** Lines drawn at once. The rest is one click away: a build can print a hundred thousand. */
const SHOWN = 3000;

const Line = memo(function Line({ n, text, q, current }: { n: number; text: string; q: string; current: boolean }) {
  let body: ReactNode = text;
  if (q) {
    const parts: ReactNode[] = [], low = text.toLowerCase();
    let at = 0;
    for (let i = low.indexOf(q); i >= 0; i = low.indexOf(q, i + q.length)) { parts.push(text.slice(at, i), <mark key={i}>{text.slice(i, i + q.length)}</mark>); at = i + q.length; }
    if (parts.length) body = [...parts, text.slice(at)];
  }
  return <div className="ap-line" data-tone={lineTone(text)} data-current={current ? '' : undefined} data-n={n}><span className="ap-line-n" aria-hidden>{n}</span><span className="ap-line-t">{body}</span></div>;
});

export function LogView({ text, label, streaming, empty, note }: {
  text: string; label: string;
  /** More may still arrive: shows the follow control. */
  streaming: boolean;
  /** Shown in place of the lines while there are none. */
  empty: ReactNode;
  note?: ReactNode;
}) {
  const lines = useMemo(() => logLines(text), [text]);
  const [follow, setFollow] = useState(true);
  const [seen, setSeen] = useState(0);          // lines there were when following stopped
  const [all, setAll] = useState(false);
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const [copied, setCopied] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const needle = q.trim().toLowerCase();
  const hits = useMemo(() => (needle ? lines.flatMap((l, i) => (l.toLowerCase().includes(needle) ? [i] : [])) : []), [lines, needle]);
  const hit = hits.length ? hits[Math.min(at, hits.length - 1)] : -1;
  const from = all || (hit >= 0 && hit < lines.length - SHOWN) ? 0 : Math.max(0, lines.length - SHOWN);

  const stop = () => { setFollow(false); setSeen(lines.length); };
  useLayoutEffect(() => { if (follow && !needle && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines, follow, needle]);
  useEffect(() => {
    if (hit < 0) return;
    const row = box.current?.querySelector(`[data-n="${hit + 1}"]`) as HTMLElement | null;
    if (row && box.current) box.current.scrollTop = row.offsetTop - box.current.clientHeight / 2;
  }, [hit, needle]);
  // Scrolling up to read stops following; reaching the end again resumes it. Only a move up counts as reading: lines
  // that arrive or wrap again also leave the end, with nobody having scrolled.
  const top = useRef(0);
  const onScroll = () => {
    const b = box.current;
    if (!b) return;
    const up = b.scrollTop < top.current - 2;
    top.current = b.scrollTop;
    if (needle) return;
    if (b.scrollHeight - b.scrollTop - b.clientHeight < 24) { if (!follow) setFollow(true); } else if (up && follow) stop();
  };
  const step = (by: number) => hits.length && setAt((Math.min(at, hits.length - 1) + by + hits.length) % hits.length);
  const copy = async () => {
    try { await navigator.clipboard.writeText(lines.join('\n')); } catch { return; }
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };
  const fresh = follow ? 0 : Math.max(0, lines.length - seen);

  return (
    <section className="ap-log" aria-label={label}>
      <div className="ap-log-bar">
        <div className="ap-log-find">
          <MagnifyingGlass size={14} aria-hidden />
          <input value={q} placeholder="Find in log" aria-label="Find in log" spellCheck={false} autoComplete="off"
            onChange={(e) => { setQ(e.target.value); setAt(0); if (e.target.value && follow) stop(); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); } else if (e.key === 'Escape' && q) { e.stopPropagation(); setQ(''); } }} />
          {needle && <>
            <span className="ap-log-count" role="status">{hits.length ? `${Math.min(at, hits.length - 1) + 1}/${hits.length}` : 'None'}</span>
            <button type="button" aria-label="Previous match" disabled={!hits.length} onClick={() => step(-1)}><ArrowUp size={14} aria-hidden /></button>
            <button type="button" aria-label="Next match" disabled={!hits.length} onClick={() => step(1)}><ArrowDown size={14} aria-hidden /></button>
            <button type="button" aria-label="Clear search" onClick={() => setQ('')}><X size={14} aria-hidden /></button>
          </>}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {note}
          {streaming && lines.length > 0 && (
            <Button variant="ghost" size="sm" aria-pressed={follow} onClick={() => (follow ? stop() : (setQ(''), setFollow(true)))}>
              {follow ? <Pause aria-hidden /> : <Play aria-hidden />}{follow ? 'Pause' : fresh ? `${fresh} new` : 'Follow'}
            </Button>
          )}
          <Button variant="ghost" size="sm" icon aria-label={copied ? 'Copied' : 'Copy log'} title="Copy log" disabled={!lines.length} onClick={copy}>{copied ? <Check aria-hidden /> : <CopySimple aria-hidden />}</Button>
        </div>
      </div>
      <div ref={box} className="ap-log-box" tabIndex={0} role="log" aria-live="off" aria-label={label} onScroll={onScroll}>
        {from > 0 && <button type="button" className="ap-log-more" onClick={() => { stop(); setAll(true); }}>Show {from.toLocaleString()} earlier lines</button>}
        {lines.length ? lines.slice(from).map((l, i) => <Line key={from + i} n={from + i + 1} text={l} q={needle} current={from + i === hit} />) : <div className="ap-log-empty">{empty}</div>}
      </div>
    </section>
  );
}
