'use client';

// Table pieces, pagination, breadcrumb, kbd, separator, card, empty state, code block.

import { ArrowDown, ArrowUp, ArrowsDownUp as ArrowUpDown, Check, CaretLeft as ChevronLeft, CaretRight as ChevronRight, CopySimple as Copy } from '@phosphor-icons/react';
import { Fragment, useEffect, useRef, useState, type ReactNode, type ThHTMLAttributes } from 'react';
import { Button } from './button';
import { cx } from './cx';

/* ── table ────────────────────────────────────────────────────────────────── */

export type SortDir = 'ascending' | 'descending';

/**
 * A header cell whose button sorts the column. aria-sort sits on the <th> of the sorted column only.
 * Numeric columns (`num`) right-align, header included, and put the arrow on the left.
 */
export function SortHeader({
  children, active, dir, onSort, num, ...rest
}: ThHTMLAttributes<HTMLTableCellElement> & { active: boolean; dir: SortDir; onSort: () => void; num?: boolean }) {
  const Icon = !active ? ArrowUpDown : dir === 'ascending' ? ArrowUp : ArrowDown;
  return (
    <th scope="col" aria-sort={active ? dir : undefined} data-num={num ? '' : undefined} {...rest}>
      <button type="button" className="ui-sort ui-focus hit-area-y-[6px]" data-active={active ? '' : undefined} onClick={onSort}>
        {children}<Icon strokeWidth={1.5} aria-hidden />
      </button>
    </th>
  );
}

/* ── pagination ───────────────────────────────────────────────────────────── */

/** Page numbers with the first, the last and a window around the current one; gaps elsewhere. */
export function pageWindow(page: number, pages: number): Array<number | 'gap'> {
  const keep = new Set([1, pages, page - 1, page, page + 1].filter(p => p >= 1 && p <= pages));
  const out: Array<number | 'gap'> = [];
  let last = 0;
  for (const p of [...keep].sort((a, b) => a - b)) {
    if (p - last > 1) out.push('gap');
    out.push(p);
    last = p;
  }
  return out;
}

export function Pagination({
  page, pageSize, total, onPage, noun = 'rows',
}: { page: number; pageSize: number; total: number; onPage: (page: number) => void; noun?: string }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <nav aria-label="Pagination" className="ui-pagination">
      <span className="tabular-nums" aria-live="polite">{from}–{to} of {total} {noun}</span>
      <ul className="ui-pages">
        <li>
          <Button size="sm" icon variant="ghost" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <ChevronLeft strokeWidth={1.5} />
          </Button>
        </li>
        {pageWindow(page, pages).map((p, i) => p === 'gap'
          ? <li key={`g${i}`} className="ui-page-gap" aria-hidden>…</li>
          : (
            <li key={p} className="max-sm:hidden">
              <Button size="sm" variant="secondary" className="ui-page" style={{ minWidth: 32, padding: '0 8px' }}
                aria-current={p === page ? 'page' : undefined} aria-label={`Page ${p}`} onClick={() => onPage(p)}>
                {p}
              </Button>
            </li>
          ))}
        <li>
          <Button size="sm" icon variant="ghost" aria-label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            <ChevronRight strokeWidth={1.5} />
          </Button>
        </li>
      </ul>
    </nav>
  );
}

/* ── breadcrumb ───────────────────────────────────────────────────────────── */

export function Breadcrumb({ items }: { items: Array<{ label: string; href?: string }> }) {
  return (
    <nav aria-label="Breadcrumb" className="ui-breadcrumb">
      <ol>
        {items.map((it, i) => {
          const last = i === items.length - 1;
          return (
            <Fragment key={`${it.label}${i}`}>
              <li>
                {last || !it.href
                  ? <span aria-current={last ? 'page' : undefined}>{it.label}</span>
                  : <a href={it.href} className="hit-area-y-3">{it.label}</a>}
              </li>
              {!last && <li className="ui-crumb-sep" aria-hidden>/</li>}
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}

/* ── kbd, separator ───────────────────────────────────────────────────────── */

/** One key per <kbd>; a chord is several inside a combo. */
export function Kbd({ keys, label }: { keys: string[]; label?: string }) {
  if (keys.length === 1) return <kbd className="ui-kbd" aria-label={label}>{keys[0]}</kbd>;
  return (
    <kbd className="ui-kbd-combo" aria-label={label}>
      {keys.map(k => <kbd key={k} className="ui-kbd">{k}</kbd>)}
    </kbd>
  );
}

export function Separator({ orientation = 'horizontal', label, decorative = true }: { orientation?: 'horizontal' | 'vertical'; label?: string; decorative?: boolean }) {
  if (label) return <div className="ui-sep-label" role="separator" aria-label={label}>{label}</div>;
  return (
    <div className="ui-sep" data-orientation={orientation}
      role={decorative ? 'none' : 'separator'} aria-orientation={decorative ? undefined : orientation} />
  );
}

/* ── card / panel ─────────────────────────────────────────────────────────── */

/** One hairline frame around one object. Never nest a card in a card. */
export function Card({
  title, description, actions, footer, children, className, as: Tag = 'section',
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  children?: ReactNode;
  className?: string;
  as?: 'section' | 'div' | 'article';
}) {
  return (
    <Tag className={cx('ui-card', className)}>
      {(title || actions) && (
        <header className="ui-card-head">
          <div style={{ minWidth: 0 }}>
            {title && <h3 className="ui-card-title">{title}</h3>}
            {description && <p className="ui-card-desc">{description}</p>}
          </div>
          {actions && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{actions}</div>}
        </header>
      )}
      {children && <div className="ui-card-body">{children}</div>}
      {footer && <footer className="ui-card-foot">{footer}</footer>}
    </Tag>
  );
}

/* ── empty state ──────────────────────────────────────────────────────────── */

/**
 * What is missing, and the one action that fills it. `art` takes a voxel piece from
 * app/_landing/feature-art.tsx: platinum cubes, static, never purple.
 */
export function EmptyState({ art, title, children, actions }: { art?: ReactNode; title: ReactNode; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="ui-empty">
      {art && <div className="ui-empty-art" aria-hidden>{art}</div>}
      <h3 className="ui-empty-title">{title}</h3>
      {children && <div className="ui-empty-desc">{children}</div>}
      {actions && <div className="ui-empty-actions">{actions}</div>}
    </div>
  );
}

/* ── code block ───────────────────────────────────────────────────────────── */

/** Strings violet, comments muted, the rest body. Enough for shell and short SDK snippets. */
export function tokenize(code: string): Array<{ t: 'str' | 'dim' | 'txt'; s: string }> {
  const out: Array<{ t: 'str' | 'dim' | 'txt'; s: string }> = [];
  const re = /("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)|((?:^|(?<=\s))(?:#|\/\/)[^\n]*)/g;
  let at = 0;
  for (const m of code.matchAll(re)) {
    if (m.index! > at) out.push({ t: 'txt', s: code.slice(at, m.index) });
    out.push({ t: m[1] ? 'str' : 'dim', s: m[0] });
    at = m.index! + m[0].length;
  }
  if (at < code.length) out.push({ t: 'txt', s: code.slice(at) });
  return out;
}

export function CodeBlock({ code, lang, label }: { code: string; lang: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); } catch { return; }
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1600);
  };
  return (
    <figure className="ui-code" style={{ margin: 0 }}>
      <figcaption className="ui-code-head">
        <span className="ui-code-lang">{label ?? lang}</span>
        <Button variant="ghost" size="sm" onClick={copy} aria-label={copied ? 'Copied' : `Copy ${label ?? lang} code`}>
          {copied ? <Check strokeWidth={1.5} /> : <Copy strokeWidth={1.5} />}
          <span aria-hidden>{copied ? 'Copied' : 'Copy'}</span>
        </Button>
        <span className="ui-sr" aria-live="polite">{copied ? 'Copied to clipboard' : ''}</span>
      </figcaption>
      <pre tabIndex={0} className="ui-focus" aria-label={`${label ?? lang} code`}>
        <code>
          {tokenize(code).map((p, i) => p.t === 'txt' ? p.s
            : <span key={i} className={p.t === 'str' ? 'ui-tok-str' : 'ui-tok-dim'}>{p.s}</span>)}
        </code>
      </pre>
    </figure>
  );
}
