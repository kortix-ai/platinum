'use client';

// Observability: what an app printed, kept after the VM that printed it is gone. The time picked here is the page's.
// Where nothing is kept, or the control plane does not know yet, `vmLog` (the log inside the VM) is shown instead.

import { useEffect, useState, type ReactNode } from 'react';
import { ArrowLeft, X } from '@phosphor-icons/react';
import { Button, Segmented } from '@/components/ui/button';
import { fmtSpan, NO_FILTER, RANGES, type LogFilter, type Range, type Span } from '@/lib/appObserve';
import type { App } from '@/lib/apps';
import { ObserveLogs, useLogSearch } from './observe-logs';
import './observe.css';

/** What is looked for in the log, and when. */
function useView() {
  const [range, setRange] = useState<Range>('1h');
  const [span, setSpan] = useState<Span | null>(null);
  const [filter, setFilter] = useState<LogFilter>(NO_FILTER);
  const [live, setLive] = useState(false);
  return { range, setRange, span, setSpan, filter, setFilter, live, setLive };
}

export function ObservePage({ app, vmLog }: { app: App; vmLog: ReactNode }) {
  const view = useView(), [inVm, setInVm] = useState(false);
  // Behind the VM's own log nothing saved is read.
  return inVm ? <><Button className="mb-4" onClick={() => setInVm(false)}><ArrowLeft aria-hidden />Saved logs</Button>{vmLog}</> : <Saved app={app} view={view} vmLog={vmLog} onVmLog={() => setInVm(true)} />;
}

function Saved({ app, view: { range, setRange, span, setSpan, filter, setFilter, live, setLive }, vmLog, onVmLog }: { app: App; view: ReturnType<typeof useView>; vmLog: ReactNode; onVmLog: () => void }) {
  const q = useSettled(filter.q);
  const settled = { ...filter, q };
  const search = useLogSearch(app.id, settled, range, span, live && !span);

  if (search.problem?.kind === 'off' && !search.page) return vmLog;
  const pick = (r: Range) => { setRange(r); setSpan(null); };
  return (
    <div className="ob">
      <div className="ob-bar">
        <Segmented name="observe-range" label="Time range" value={span ? '' : range} onChange={(v) => pick(v as Range)} options={Object.keys(RANGES).map((r) => ({ value: r, label: r }))} />
        {span && <span className="ob-chip tabular-nums">{fmtSpan(span, Date.now())}<button type="button" aria-label="Clear the picked time" onClick={() => setSpan(null)}><X size={14} aria-hidden /></button></span>}
      </div>
      <ObserveLogs app={app} filter={filter} settled={settled} onFilter={setFilter} range={range} span={span} onSpan={(s) => { setSpan(s); setLive(false); }} search={search} live={live} onLive={(on) => { setLive(on); if (on) setSpan(null); }} onRange={pick} onVmLog={onVmLog}
        onAround={(l) => { setFilter({ ...NO_FILTER, vm: l.vm }); setSpan([l.t - 30_000, l.t + 30_000]); setLive(false); }} />
    </div>
  );
}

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
