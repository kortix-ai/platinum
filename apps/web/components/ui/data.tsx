'use client';

// Table pieces, pagination, breadcrumb, kbd, separator, card, empty state, code block.

import { ArrowDown, ArrowUp, ArrowsDownUp as ArrowUpDown, Check, CaretLeft as ChevronLeft, CaretRight as ChevronRight, CopySimple as Copy } from '@phosphor-icons/react';
import { Fragment, useEffect, useRef, useState, type ReactNode, type ThHTMLAttributes } from 'react';
import { Breadcrumb as BaseBreadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '@/components/base/breadcrumb';
import { Card as BaseCard, CardAction, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from '@/components/base/card';
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/base/empty';
import { Kbd as BaseKbd, KbdGroup } from '@/components/base/kbd';
import { Pagination as BasePagination, PaginationContent, PaginationItem } from '@/components/base/pagination';
import { Separator as BaseSeparator } from '@/components/base/separator';
import { Button } from './button';
export { Frame } from '@/components/base/frame';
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
    <BasePagination aria-label="Pagination" className="ui-pagination">
      <span className="tabular-nums" aria-live="polite">{from}–{to} of {total} {noun}</span>
      <PaginationContent className="ui-pages">
        <PaginationItem>
          <Button size="sm" icon variant="ghost" aria-label="Previous page" disabled={page <= 1} onClick={() => onPage(page - 1)}>
            <ChevronLeft strokeWidth={1.5} />
          </Button>
        </PaginationItem>
        {pageWindow(page, pages).map((p, i) => p === 'gap'
          ? <PaginationItem key={`g${i}`} aria-hidden className="ui-page-gap w-[24px] text-center text-muted-foreground">…</PaginationItem>
          : (
            <PaginationItem key={p} className="max-sm:hidden">
              <Button size="sm" variant="secondary"
                className="ui-page min-w-[32px] px-[8px] aria-[current=page]:border-(--ui-accent) aria-[current=page]:bg-transparent aria-[current=page]:text-primary"
                aria-current={p === page ? 'page' : undefined} aria-label={`Page ${p}`} onClick={() => onPage(p)}>
                {p}
              </Button>
            </PaginationItem>
          ))}
        <PaginationItem>
          <Button size="sm" icon variant="ghost" aria-label="Next page" disabled={page >= pages} onClick={() => onPage(page + 1)}>
            <ChevronRight strokeWidth={1.5} />
          </Button>
        </PaginationItem>
      </PaginationContent>
    </BasePagination>
  );
}

/* ── breadcrumb ───────────────────────────────────────────────────────────── */

export function Breadcrumb({ items }: { items: Array<{ label: string; href?: string }> }) {
  return (
    <BaseBreadcrumb aria-label="Breadcrumb" className="ui-breadcrumb">
      <BreadcrumbList>
        {items.map((it, i) => {
          const last = i === items.length - 1;
          return (
            <Fragment key={`${it.label}${i}`}>
              <BreadcrumbItem>
                {last || !it.href
                  ? <BreadcrumbPage aria-current={last ? 'page' : undefined}>{it.label}</BreadcrumbPage>
                  : <BreadcrumbLink href={it.href} className="hit-area-y-3">{it.label}</BreadcrumbLink>}
              </BreadcrumbItem>
              {!last && <BreadcrumbSeparator aria-hidden>/</BreadcrumbSeparator>}
            </Fragment>
          );
        })}
      </BreadcrumbList>
    </BaseBreadcrumb>
  );
}

/* ── kbd, separator ───────────────────────────────────────────────────────── */

/** One key per <kbd>; a chord is several inside a combo. */
export function Kbd({ keys, label }: { keys: string[]; label?: string }) {
  if (keys.length === 1) return <BaseKbd className="ui-kbd" aria-label={label}>{keys[0]}</BaseKbd>;
  return (
    <KbdGroup className="ui-kbd-combo" aria-label={label}>
      {keys.map(k => <BaseKbd key={k} className="ui-kbd">{k}</BaseKbd>)}
    </KbdGroup>
  );
}

export function Separator({ orientation = 'horizontal', label, decorative = true }: { orientation?: 'horizontal' | 'vertical'; label?: string; decorative?: boolean }) {
  if (label) {
    return (
      <div role="separator" aria-label={label}
        className="flex items-center gap-[12px] font-[family-name:var(--ui-mono)] text-[11px] uppercase tracking-[.06em] text-muted-foreground before:h-px before:flex-1 before:bg-border before:content-[''] after:h-px after:flex-1 after:bg-border after:content-['']">
        {label}
      </div>
    );
  }
  return <BaseSeparator orientation={orientation} role={decorative ? 'none' : undefined} aria-orientation={decorative ? undefined : orientation} />;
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
    <BaseCard className={cx('ui-card', className)} render={<Tag />}>
      {(title || actions) && (
        <CardHeader render={<header />}>
          <div className="min-w-0">
            {title && <CardTitle render={<h3 />}>{title}</CardTitle>}
            {description && <CardDescription render={<p />}>{description}</CardDescription>}
          </div>
          {actions && <CardAction>{actions}</CardAction>}
        </CardHeader>
      )}
      {children && <CardPanel>{children}</CardPanel>}
      {footer && <CardFooter render={<footer />}>{footer}</CardFooter>}
    </BaseCard>
  );
}

/* ── empty state ──────────────────────────────────────────────────────────── */

/**
 * What is missing, and the one action that fills it. `art` takes a voxel piece from
 * app/_landing/feature-art.tsx: platinum cubes, static, never purple.
 */
export function EmptyState({ art, title, children, actions }: { art?: ReactNode; title: ReactNode; children?: ReactNode; actions?: ReactNode }) {
  return (
    <Empty className="ui-empty">
      <EmptyHeader>
        {art && <EmptyMedia aria-hidden>{art}</EmptyMedia>}
        <EmptyTitle>{title}</EmptyTitle>
        {children && <EmptyDescription>{children}</EmptyDescription>}
      </EmptyHeader>
      {actions && <EmptyContent>{actions}</EmptyContent>}
    </Empty>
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
