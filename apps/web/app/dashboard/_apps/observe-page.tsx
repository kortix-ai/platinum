'use client';

// Observability: who came to an app, and what it printed, kept after the VM that served them is gone. The time range is
// the page's: a time picked in a chart or in the log narrows the log, and the charts keep their range and show it.
// `only`: the log by itself, with the window to itself. Where nothing is kept, or the control plane does not know yet,
// `vmLog` (the log inside the VM) is shown instead of the saved one.

import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, X } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { fmtSpan, NO_FILTER, RANGES, vmName, type LogFilter, type Range, type Span } from '@/lib/appObserve';
import { runsInVm, type App } from '@/lib/apps';
import { ANY_TRACE, type Trace } from '@/lib/appTraces';
import { EVERY, RequestCharts, useRequests } from './observe-charts';
import { ObserveLogs, useLogSearch } from './observe-logs';
import { TraceDrawer } from './trace-drawer';
import { slowDots, Traces } from './trace-list';
import { useTraces } from './use-traces';
import './observe.css';

export function ObservePage({ app, only, vmLog }: { app: App; only: boolean; vmLog: ReactNode }) {
  const view = useView(), [inVm, setInVm] = useState(false);
  if (!runsInVm(app)) return <Site app={app} />;
  // Behind the VM's own log nothing saved is read.
  return inVm ? <><Button className="mb-4" onClick={() => setInVm(false)}><ArrowLeft aria-hidden />Saved logs</Button>{vmLog}</> : <Observed {...{ app, only, view, vmLog }} onVmLog={() => setInVm(true)} />;
}

/** What is looked for in the log, and when. */
function useView() {
  const [range, setRange] = useState<Range>('1h');
  const [span, setSpan] = useState<Span | null>(null);
  const [filter, setFilter] = useState<LogFilter>(NO_FILTER);
  const [live, setLive] = useState(false);
  return { range, setRange, span, setSpan, filter, setFilter, live, setLive };
}

function Observed({ app, only, view: { range, setRange, span, setSpan, filter, setFilter, live, setLive }, vmLog, onVmLog }: { app: App; only: boolean; view: ReturnType<typeof useView>; vmLog: ReactNode; onVmLog: () => void }) {
  const q = useSettled(filter.q);
  const settled = { ...filter, q };
  const search = useLogSearch(app.id, settled, range, span, live && !span);
  const requests = useRequests(app.id, range, filter.vm, !only);
  const [trace, setTrace] = useState<Trace | null>(null);
  const slowest = useTraces(app.id, only ? null : { filter: { ...ANY_TRACE, vm: filter.vm }, range, span: null }, EVERY[range]);

  const unsaved = search.problem?.kind === 'off' && !search.page;
  if (unsaved && requests.off) return vmLog;
  const pick = (s: Span) => { setSpan(s); setLive(false); };
  const wide = (r: Range) => { setRange(r); setSpan(null); };
  return (
    <div className="ob" data-only={only || undefined}>
      <Bar range={range} picked={!!span} onRange={wide}>
        {span && <Chip clear="Clear the picked time" onClear={() => setSpan(null)}>{fmtSpan(span, Date.now())}</Chip>}
        {filter.vm && !requests.off && <Chip clear="Show every VM" onClear={() => setFilter({ ...filter, vm: '' })}>VM {vmName(filter.vm)}</Chip>}
      </Bar>
      {!requests.off && <RequestCharts {...requests} range={range} vm={filter.vm} slow={slowDots(slowest, setTrace)} picked={span} onPick={unsaved ? undefined : pick} />}
      {!only && <Traces app={app} slowest={slowest} range={range} span={span} vm={filter.vm} onRange={wide} onOpen={setTrace} />}
      <TraceDrawer app={app} t={trace} onClose={() => setTrace(null)} onLogs={(f, during) => { setFilter({ ...NO_FILTER, ...f }); pick(during); }} />
      {unsaved ? vmLog : (
        <ObserveLogs app={app} only={only} noted={requests.data?.unsure} filter={filter} settled={settled} onFilter={setFilter} range={range} span={span} onSpan={pick} search={search} live={live} onLive={(on) => { setLive(on); if (on) setSpan(null); }} onRange={wide} onVmLog={onVmLog}
          onAround={(l) => { setFilter({ ...NO_FILTER, vm: l.vm }); pick([l.t - 30_000, l.t + 30_000]); }} />
      )}
    </div>
  );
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
