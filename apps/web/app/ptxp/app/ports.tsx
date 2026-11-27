'use client';

// Ports: what listens on a running box, and a private preview of any of it.
// Read over exec from /proc/net/tcp{,6} while the panel is open (an exec counts as
// activity, so a closed panel never keeps an idle box awake). "Open" exposes the
// port privately (docs/networking.md) and opens the preview URL with its token.
// On a linked computer the same ports are already on localhost (`ptxp link`).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import { type Box, type Port, errText, exposePort, listPorts } from './lib';
import { Dots, Glyph, cx } from './ui';
import { Button } from '@/components/ui/button';

const POLL_MS = 5000;

export function PortsPanel({ box }: { box: Box }) {
  const [ports, setPorts] = useState<Port[] | null>(null);
  const [err, setErr] = useState('');
  const [opening, setOpening] = useState<number | null>(null);
  const alive = useRef(true);
  // set on every mount: dev StrictMode unmounts and remounts once
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    try { const p = await listPorts(box); if (alive.current) { setPorts(p); setErr(''); } }
    catch (e: any) { if (alive.current && e?.status !== 401) setErr(errText(e)); }
  }, [box.id]); // the poll hands a new Box each time; the id is what matters
  useEffect(() => {
    let iv: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (!iv) { load(); iv = setInterval(load, POLL_MS); } };
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    const vis = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', vis);
    if (!document.hidden) start();
    return () => { stop(); document.removeEventListener('visibilitychange', vis); };
  }, [load]);

  const open = async (port: number) => {
    // The tab opens inside the click (no popup block), then follows the URL once
    // the API answers; the token never leaves this page's memory and that tab.
    const w = window.open('about:blank', '_blank');
    setOpening(port);
    try {
      const url = await exposePort(box, port);
      if (w) { w.opener = null; w.location.replace(url); } else window.location.assign(url);
    } catch (e) { w?.close(); toast.error(errText(e)); }
    finally { if (alive.current) setOpening(null); }
  };

  return (
    <div className="mt-4 border border-[var(--x-line)] bg-[var(--x-sunk)]">
      <div className="flex items-center gap-2 border-b border-[var(--x-line)] px-3 py-2">
        <span className="text-[9px] uppercase tracking-[0.24em] text-[var(--x-mut)]">Listening</span>
        <span className="ml-auto text-[10px] text-[var(--x-faint)]">ports ≥ 1024 · live</span>
      </div>
      {err ? (
        <div className="flex items-center gap-2 px-3 py-3 text-[12px] text-[var(--x-dim)]">
          <span className="text-[var(--x-err)]">✗</span><span className="min-w-0 flex-1 truncate" title={err}>{err}</span>
          <Button variant="ghost" size="sm" onClick={load}>retry</Button>
        </div>
      ) : ports === null ? (
        <div className="px-3 py-3"><Dots /></div>
      ) : !ports.length ? (
        <p className="px-3 py-3 text-[12px] leading-relaxed text-[var(--x-mut)]">
          Nothing listening yet. Start a dev server on the box; it shows here within seconds.
        </p>
      ) : (
        <ul className="divide-y divide-[var(--x-line)]">
          {ports.map((p) => (
            <li key={p.port} className="flex items-center gap-3 px-3 py-2">
              <span className="h-1.5 w-1.5 shrink-0 bg-[var(--x-accent)]" />
              <span className="w-14 shrink-0 text-[13px] tabular-nums text-[var(--x-fg)]">{p.port}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-[var(--x-mut)]">{p.proc || `localhost:${p.port}`}</span>
              {p.here && (
                <span className={cx('hidden shrink-0 text-[11px] tabular-nums sm:inline', p.here.shifted ? 'text-[var(--x-warn)]' : 'text-[var(--x-dim)]')}
                  title={p.here.shifted ? `${p.here.why ?? `${p.port} is taken there`}; it moves to ${p.port} once that is free` : `On ${p.here.computer ?? 'your computer'} at the same port`}>
                  {p.here.shifted ? `your computer: localhost:${p.here.local} (shifted)` : `your computer: localhost:${p.here.local}`}
                </span>
              )}
              {p.loopback && <span className="hidden shrink-0 text-[10px] uppercase tracking-[0.16em] text-[var(--x-faint)] sm:inline" title="Bound to 127.0.0.1 / ::1 only">loopback</span>}
              <Button variant="secondary" className="shrink-0" disabled={opening != null} onClick={() => open(p.port)}
                title={`Open a private preview of port ${p.port}`}>
                {opening === p.port ? 'opening…' : <>Open {Glyph.external(11)}</>}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
