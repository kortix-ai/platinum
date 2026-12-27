'use client';

// Observability: who came to an app, and what it printed, kept after the VM that served them is gone. The time range is
// the page's: a time picked in a chart or in the log narrows the log, and the charts keep their range and show it.
// `only`: the log by itself, with the window to itself. Where nothing is kept, or the control plane does not know yet,
// `vmLog` (the log inside the VM) is shown instead of the saved one.

import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, X } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { fmtSpan, NO_FILTER, RANGES, rangeBackTo, ranDuring, vmName, type LogFilter, type LogLine, type Range, type Span } from '@/lib/appObserve';
import { runsInVm, type App, type Deployment } from '@/lib/apps';
import { ANY_TRACE, type Trace } from '@/lib/appTraces';
import { EVERY, RequestCharts, useRequests } from './observe-charts';
import { ObserveLogs, useLogSearch } from './observe-logs';
import { TraceDrawer } from './trace-drawer';
import { slowDots, Traces } from './trace-list';
import { useTraces } from './use-traces';
import './observe.css';

export function ObservePage({ app, only, vmLog }: { app: App; only: boolean; vmLog: ReactNode }) {
  const view = useView('1h'), [inVm, setInVm] = useState(false);
  if (!runsInVm(app)) return <Site app={app} />;
  // Behind the VM's own log nothing saved is read.
  return inVm ? <><Button className="mb-4" onClick={() => setInVm(false)}><ArrowLeft aria-hidden />Saved logs</Button>{vmLog}</> : <Observed {...{ app, only, view, vmLog }} onVmLog={() => setInVm(true)} />;
}

/** What is looked for in the log, and when. `base` stays, whatever else is looked for. */
function useView(start: Range, base: LogFilter = NO_FILTER) {
  const [range, setRange] = useState<Range>(start);
  const [span, setSpan] = useState<Span | null>(null);
  const [filter, setFilter] = useState<LogFilter>(base);
  const [live, setLive] = useState(false);
  const pick = (s: Span) => { setSpan(s); setLive(false); };
  return {
    base, range, span, filter, live, pick, clear: () => setSpan(null),
    onSpan: pick, onRange: (r: Range) => { setRange(r); setSpan(null); }, onFilter: (f: LogFilter) => setFilter({ ...f, release: base.release }),
    onLive: (on: boolean) => { setLive(on); if (on) setSpan(null); },
    onAround: (l: LogLine) => { setFilter({ ...base, vm: l.vm }); pick([l.t - 30_000, l.t + 30_000]); },
  };
}

/** The log of a view. `whole`: the time there is anything of, once that is over. */
function useLogView(app: App, { base: _, pick: __, clear: ___, span, ...view }: ReturnType<typeof useView>, whole: Span | null = null) {
  const q = useSettled(view.filter.q), settled = { ...view.filter, q }, during = span ?? whole, live = view.live && !during;
  return { ...view, settled, live, span: during, picked: !!span, search: useLogSearch(app.id, settled, view.range, during, live) };
}

function Observed({ app, only, view, vmLog, onVmLog }: { app: App; only: boolean; view: ReturnType<typeof useView>; vmLog: ReactNode; onVmLog: () => void }) {
  const log = useLogView(app, view), { range, span, filter, pick } = view;
  const requests = useRequests(app.id, range, filter.vm, !only);
  const [trace, setTrace] = useState<Trace | null>(null);
  const slowest = useTraces(app.id, only ? null : { filter: { ...ANY_TRACE, vm: filter.vm }, range, span: null }, EVERY[range]);

  const unsaved = log.search.problem?.kind === 'off' && !log.search.page;
  if (unsaved && requests.off) return vmLog;
  return (
    <div className="ob" data-only={only || undefined}>
      <Bar range={range} picked={!!span} onRange={view.onRange}>
        {span && <Chip clear="Clear the picked time" onClear={view.clear}>{fmtSpan(span, Date.now())}</Chip>}
        {filter.vm && !requests.off && <Chip clear="Show every VM" onClear={() => view.onFilter({ ...filter, vm: '' })}>VM {vmName(filter.vm)}</Chip>}
      </Bar>
      {!requests.off && <RequestCharts {...requests} range={range} vm={filter.vm} slow={slowDots(slowest, setTrace)} picked={span} onPick={unsaved ? undefined : pick} />}
      {!only && <Traces app={app} slowest={slowest} range={range} span={span} vm={filter.vm} onRange={view.onRange} onOpen={setTrace} />}
      <TraceDrawer app={app} t={trace} onClose={() => setTrace(null)} onLogs={(f, during) => { view.onFilter({ ...NO_FILTER, ...f }); pick(during); }} />
      {unsaved ? vmLog : <ObserveLogs app={app} only={only} noted={requests.data?.unsure} {...log} onVmLog={onVmLog} />}
    </div>
  );
}

/** What one release printed, from its start to its end, on its own page; `title` is what it is picked with there. */
export function ReleaseOutput({ app, d, title }: { app: App; d: Deployment; title: ReactNode }) {
  const view = useView(rangeBackTo(Date.parse(d.started_at ?? d.createdAt ?? ''), Date.now()), { ...NO_FILTER, release: d.seq });
  const log = useLogView(app, view, ranDuring(app, d));
  return <ObserveLogs app={app} title={<div className="flex flex-wrap items-center gap-3">{title}{view.span && <Chip clear="Clear the picked time" onClear={view.clear}>{fmtSpan(view.span, Date.now())}</Chip>}</div>} {...log} />;
}

/** A static site: it has visitors, and nothing that prints. */
function Site({ app }: { app: App }) {
  const [range, setRange] = useState<Range>('24h');
  const requests = useRequests(app.id, range, '', true);
  // There is nothing else here: so it says why, and comes back by itself when the API can answer.
  return <div className="ob"><Bar range={range} picked={false} onRange={setRange} /><RequestCharts {...requests} range={range} /></div>;
}

function Bar({ range, picked, onRange, children }: { range: Range; picked: boolean; onRange: (r: Range) => void; children?: ReactNode }) {
  return (
    <div className="ob-bar">
      <Segmented name="observe-range" label="Time range" value={picked ? '' : range} onChange={(v) => onRange(v as Range)} options={Object.keys(RANGES).map((r) => ({ value: r, label: r }))} />
      {children}
    </div>
  );
}
const Chip = ({ children, clear, onClear }: { children: ReactNode; clear: string; onClear: () => void }) => (
  <span className="ob-chip tabular-nums">{children}<button type="button" aria-label={clear} onClick={onClear}><X size={14} aria-hidden /></button></span>
);

/** What was typed, once the typing stops. Cleared, it is cleared at once. */
function useSettled(text: string): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    if (!text) { setSettled(text); return; }
    const t = setTimeout(() => setSettled(text), 300);
    return () => clearTimeout(t);
  }, [text]);
  return text ? settled : '';
}
