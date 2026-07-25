'use client';

// A "new tab" is a full-pane CHOOSER (not a clipped popover): pick what this tab
// becomes. Terminal up top, then any still-running session to reattach, then PORTS
// (auto-detected listening ports as one-tap; manual entry tucked under "Advanced"),
// and a file browser filling the space below. Composed with room to breathe.

import React, { useEffect, useState } from 'react';
import { listPorts } from './lib';
import { FileBrowser } from './file-browser';

export function NewTabPane({
  sandboxId, running, exposedPorts, detached, onTerminal, onReattach, onKill, onBrowser,
}: {
  sandboxId: string;
  running: boolean;
  exposedPorts: number[];
  detached: string[];
  onTerminal: () => void;
  onReattach: (session: string) => void;
  onKill: (session: string) => void;
  onBrowser: (port: number) => void;
}) {
  const [ports, setPorts] = useState<number[] | null>(null);
  const [adv, setAdv] = useState(false);
  const [port, setPort] = useState('');
  const submit = () => { const p = parseInt(port, 10); if (p >= 1 && p <= 65535) onBrowser(p); };

  useEffect(() => {
    let cancel = false;
    if (!running) { setPorts([]); return; }
    listPorts(sandboxId).then((live) => {
      if (cancel) return;
      const merged = Array.from(new Set([...live, ...exposedPorts])).sort((a, b) => a - b);
      setPorts(merged);
    }).catch(() => !cancel && setPorts([]));
    return () => { cancel = true; };
  }, [sandboxId, running, exposedPorts]);

  return (
    <div className="h-full w-full overflow-hidden bg-[var(--tb-bg,#0a0a0c)]">
      <div className="mx-auto flex h-full w-full max-w-2xl flex-col gap-5 px-5 py-6">
        <div className="label">New tab</div>

        <button onClick={onTerminal} className="frame frame-hover flex items-center gap-3.5 px-4 py-3.5 text-left">
          <span className="text-[16px] text-[var(--tb-dim,#a1a1aa)]">▸_</span>
          <span className="min-w-0">
            <span className="block text-[13px] text-[var(--tb-fg,#e4e4e7)]">Terminal</span>
            <span className="block truncate text-[11px] text-[var(--tb-mut,#6b6b72)]">fresh persistent shell — survives reload</span>
          </span>
        </button>

        {detached.length > 0 && (
          <div>
            <div className="label mb-2">Reattach — still running</div>
            <div className="flex flex-col gap-1">
              {detached.map((s) => (
                <div key={s} className="group flex items-center frame">
                  <button className="flex flex-1 items-center gap-2 truncate px-3 py-2 text-left" onClick={() => onReattach(s)}>
                    <span className="text-[var(--tb-mut,#6b6b72)]">↺</span>
                    <span className="truncate font-mono text-[11px] text-[var(--tb-fg,#e4e4e7)]">{s}</span>
                  </button>
                  <button className="icon-btn danger mr-1.5" title="kill session" onClick={() => onKill(s)}>✕</button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="mb-2 flex items-baseline justify-between">
            <span className="label">Preview a port</span>
            <button className="text-[11px] text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]" onClick={() => setAdv((v) => !v)}>{adv ? '▾' : '▸'} Advanced</button>
          </div>
          {ports === null ? <div className="text-[11px] text-[var(--tb-mut,#6b6b72)]">scanning ports…</div>
            : ports.length ? (
              <div className="flex flex-wrap gap-1.5">
                {ports.map((p) => (
                  <button key={p} className="frame frame-hover px-2.5 py-1 font-mono text-[12px] text-[var(--tb-fg,#e4e4e7)]" onClick={() => onBrowser(p)}>:{p}</button>
                ))}
              </div>
            ) : <div className="text-[11px] text-[var(--tb-mut,#6b6b72)]">{running ? 'no listening ports detected yet' : 'sandbox not running'}</div>}
          {adv && (
            <div className="mt-2.5 flex gap-1.5">
              <input className="input h-9 flex-1 text-[13px]" inputMode="numeric" placeholder="port — e.g. 3000" value={port}
                onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ''))} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
              <button className="btn-secondary h-9 px-3" onClick={submit}>Open</button>
            </div>
          )}
        </div>

        {running && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="label mb-2">Files</div>
            <FileBrowser sandboxId={sandboxId} />
          </div>
        )}
      </div>
    </div>
  );
}
