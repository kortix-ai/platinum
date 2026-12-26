'use client';

// One request, step by step, in a drawer over the Observability page: where its time went, what each step was, and the
// lines it printed. What has not arrived is said, not guessed.

import { useEffect, useRef, useState, type RefObject } from 'react';
import { CaretRight } from '@phosphor-icons/react';
import { Sheet, SheetPopup, SheetTitle } from '@/components/base/sheet';
import { Button } from '@/components/ui/button';
import { Skeleton, Status } from '@/components/ui/feedback';
import { usePortalContainer } from '@/components/ui/portal';
import { fmtAt, logPage, NO_FILTER, problemOf, readSaved, searchPath, vmName, vmRuns, type LogFilter, type LogLine, type Span } from '@/lib/appObserve';
import { ARRIVING, fmtTook, stepRows, tracePath, whereItWent, wholeTrace, type SpanStep, type StepRow, type Trace, type WholeTrace } from '@/lib/appTraces';
import { appsHref, type App } from '@/lib/apps';
import { useApps } from './parts';

/** Rows drawn at first; a trace can hold thousands. */
const ROWS = 300;

type Read = { trace: WholeTrace | null; says: string; retry: boolean };

function useTrace(app: string, t: Trace) {
  const { api } = useApps();
  const [s, setS] = useState<Read>({ trace: null, says: '', retry: false });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      if (document.hidden) { timer = setTimeout(ask, 1000); return; }
      try {
        const trace = wholeTrace(await readSaved(api, tracePath(app, t.id), stop.signal));
        if (stop.signal.aborted) return;
        setS({ trace, says: trace ? '' : 'Its steps are not kept.', retry: false });
        if (trace?.partial && t.t > Date.now() - ARRIVING) timer = setTimeout(ask, 15_000);
      } catch (e: any) {
        if (stop.signal.aborted) return;
        if (e?.body?.code === 'trace_not_found') { setS({ trace: null, says: 'This request is no longer kept.', retry: false }); return; }
        const p = problemOf(e);
        setS((v) => ({ ...v, says: p.again != null ? p.says : `The steps could not be loaded: ${p.says}`, retry: p.again == null }));
        if (p.again != null) timer = setTimeout(ask, p.again);
      }
    };
    ask();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [app, t.id, turn]);
  return { ...s, again: () => { setS((v) => ({ ...v, says: '', retry: false })); setTurn((n) => n + 1); } };
}

/** The lines that carry the trace. Null: not known (yet). */
function useLines(app: string, id: string, during: Span): LogLine[] | null {
  const { api } = useApps();
  const [lines, setLines] = useState<LogLine[] | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    readSaved(api, searchPath(app, { ...NO_FILTER, trace: id }, { span: during, range: '1h', now: during[1] }), stop.signal, 3)
      .then((r) => { if (!stop.signal.aborted) setLines(logPage(r).lines.reverse()); }, () => {});   // the page's own log says what is wrong
    return () => stop.abort();
  }, [app, id]);
  return lines;
}

/** `onLogs` shows lines in the page's log, which the drawer then makes way for. */
export function TraceDrawer({ app, t, onClose, onLogs }: { app: App; t: Trace | null; onClose: () => void; onLogs: (f: Partial<LogFilter>, during: Span) => void }) {
  const [last, setLast] = useState(t);   // still there while it slides away
  if (t && t !== last) setLast(t);
  const toLogs = useRef(false), title = useRef<HTMLHeadingElement>(null);
  const leave = (f: Partial<LogFilter>, during: Span) => { toLogs.current = true; onLogs(f, during); onClose(); };
  return (
    <Sheet open={!!t} onOpenChange={(open) => { if (!open) onClose(); }} onOpenChangeComplete={(open) => { if (!open) setLast(null); }}>
      <SheetPopup side="right" className="td" portalProps={{ container: usePortalContainer() }}
        initialFocus={title}
        finalFocus={() => {
          const log = toLogs.current && document.querySelector<HTMLElement>('.ob-box');
          toLogs.current = false;
          if (log) log.closest('section')?.scrollIntoView();
          return log || true;
        }}>
        {last && <Request key={last.key} app={app} t={last} title={title} onLogs={leave} />}
      </SheetPopup>
    </Sheet>
  );
}

/** What the drawer holds. */
export function Request({ app, t, title, onLogs }: { app: App; t: Trace; title?: RefObject<HTMLHeadingElement | null>; onLogs: (f: Partial<LogFilter>, during: Span) => void }) {
  const { trace, says, retry, again } = useTrace(app.id, t);
  const during: Span = [t.t - 60_000, t.t + Math.max(600_000, (t.ms ?? 0) + 60_000)];
  const lines = useLines(app.id, t.id, during);
  // A row that was partial when it was opened learns the rest from the trace.
  const entry = trace?.spans.find((s) => s.entry), ms = t.ms ?? (trace && !trace.partial ? entry?.ms ?? trace.ms : null);
  const partial = trace ? trace.partial : t.partial, release = app.deployments?.find((d) => d.seq === t.release), went = trace && whereItWent(trace), failed = t.error || !!entry?.error;
  return (
    <div className="td-in">
      <header className="td-head">
        <SheetTitle ref={title} tabIndex={-1} className="td-title">{t.title || entry?.name || 'Unknown request'}</SheetTitle>
        <p className="td-facts tabular-nums">
          {t.status != null ? <span data-bad={failed || undefined}>{t.status}</span> : failed && <span data-bad>Failed</span>}
          {ms != null && <span>{fmtTook(ms)}</span>}
          <span>{fmtAt(t.t, Date.now(), true)}</span>
          {t.vm && <span title={t.vm}>VM {vmName(t.vm)}{!vmRuns(app, t.vm) && ' (retired)'}</span>}
          {t.release != null && <span>Release {release ? <a className="ap-link" href={appsHref({ page: 'deployment', id: app.id, deployment: release.id })}>#{t.release}</a> : `#${t.release}`}</span>}
          {partial && <Status>Partial</Status>}
        </p>
      </header>
      <div className="td-body">
        {says && <p className="td-note" role="status">{says} {retry && <button type="button" className="ap-link hit-area-y-3" onClick={again}>Try again</button>}</p>}
        {went && <p className="td-went" data-bad={failed || undefined}>{went.name && <code>{went.name}</code>} {went.says}</p>}
        {partial && <p className="td-note">Its first step has not arrived. These are the steps so far.</p>}
        {trace?.truncated && <p className="td-note">It has more steps than are shown: the first {trace.spans.length.toLocaleString()} are here.</p>}
        {trace ? <Steps trace={trace} /> : !says && <div className="grid gap-2" aria-label="Loading the steps">{[70, 52, 60, 38].map((w) => <Skeleton key={w} className="h-4" style={{ width: `${w}%` }} />)}</div>}
        <section className="td-lines">
          <div className="ap-hrow"><h3 className="ap-h">Logs</h3><div className="flex flex-wrap gap-2">
            {!!lines?.length && <Button size="sm" onClick={() => onLogs({ trace: t.id }, during)}>Open in Logs</Button>}
            <Button size="sm" onClick={() => onLogs({ vm: t.vm }, [t.t - 30_000, t.t + (ms ?? 0) + 30_000])}>Everything around it</Button>
          </div></div>
          {lines && !lines.length && <p className="td-note">No line carries this trace.</p>}
          {!!lines?.length && <ol className="td-log" tabIndex={0} aria-label="Lines of this request">
            {lines.map((l) => <li key={l.id} data-level={l.level}><span className="tabular-nums">{fmtAt(l.t, Date.now(), true)}</span><span>{l.text}</span></li>)}
          </ol>}
        </section>
      </div>
    </div>
  );
}

function Steps({ trace }: { trace: WholeTrace }) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState(false);
  const toggle = (key: string) => setOpen((v) => { const n = new Set(v); if (!n.delete(key)) n.add(key); return n; });
  const rows = stepRows(trace.spans, open), total = Math.max(trace.ms, 0.001), shown = all ? rows : rows.slice(0, ROWS);
  return (
    <section>
      <div className="td-ruler tabular-nums"><h3 className="ap-h">{trace.spans.length === 1 ? '1 step' : `${trace.spans.length.toLocaleString()} steps`}</h3><div aria-hidden>{[0, 0.25, 0.5, 0.75].map((x) => <span key={x} style={{ left: `${x * 100}%` }}>{x ? fmtTook(total * x) : '0'}</span>)}</div></div>
      <ol className="td-steps">{shown.map((r) => <Step key={r.key} r={r} total={total} open={open.has(r.key)} onToggle={() => toggle(r.key)} />)}</ol>
      {shown.length < rows.length && <Button size="sm" className="mt-3" onClick={() => setAll(true)}>Show {(rows.length - shown.length).toLocaleString()} more steps</Button>}
    </section>
  );
}

function Step({ r: { step: s, depth, again }, total, open, onToggle }: { r: StepRow; total: number; open: boolean; onToggle: () => void }) {
  const steps = again ?? [s], bad = steps.some((x) => x.error), took = steps.reduce((n, x) => n + x.ms, 0);
  return (
    <li>
      <button type="button" className="td-step" aria-expanded={open} onClick={onToggle} data-bad={bad || undefined} data-again={!!again || undefined}>
        <span className="td-name" style={{ paddingLeft: Math.min(depth, 12) * 14 }}>
          <CaretRight size={11} aria-hidden data-open={open || undefined} />
          <code title={s.what ? `${s.name}\n${s.what}` : s.name}>{s.name}</code>{again && <b>×{again.length}</b>}
        </span>
        <span className="td-lane" aria-hidden>{steps.map((x) => <i key={x.id} style={{ left: `min(${(x.from / total) * 100}%, 100% - 2px)`, width: `${(x.ms / total) * 100}%` }} />)}</span>
        <span className="td-ms tabular-nums">{bad && <span className="sr-only">Failed, </span>}{fmtTook(took)}</span>
      </button>
      {open && !again && <Detail s={s} />}
    </li>
  );
}

function Detail({ s }: { s: SpanStep }) {
  return (
    <div className="td-detail">
      {s.message && <p data-bad>{s.message}</p>}
      <dl>
        <div><dt>starts at</dt><dd className="tabular-nums">{fmtTook(s.from)}</dd></div>
        {s.attributes.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
      </dl>
      {s.events.map((e, i) => (
        <dl key={i}><div><dt>{e.name}</dt><dd className="tabular-nums">at {fmtTook(Math.max(0, e.ms))}</dd></div>{e.attributes.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
      ))}
    </div>
  );
}
