'use client';

// A "new tab" is a full-pane CHOOSER (not a clipped popover): open it, then pick what
// this tab becomes — a terminal, a reattached (still-running) session, or a browser on
// a port. Big tap targets so it works great on mobile.

import React, { useState } from 'react';

export function NewTabPane({
  detached, onTerminal, onReattach, onKill, exposedPorts, onBrowser,
}: {
  detached: string[];
  onTerminal: () => void;
  onReattach: (session: string) => void;
  onKill: (session: string) => void;
  exposedPorts: number[];
  onBrowser: (port: number) => void;
}) {
  const [port, setPort] = useState('');
  const submit = () => { const p = parseInt(port, 10); if (p >= 1 && p <= 65535) onBrowser(p); };

  return (
    <div className="h-full w-full overflow-y-auto bg-[#0a0a0c]">
      <div className="mx-auto flex min-h-full max-w-md flex-col justify-center gap-5 px-5 py-8">
        <div className="text-[11px] uppercase tracking-[0.2em] text-zinc-600">New tab</div>

        <button onClick={onTerminal}
          className="frame frame-hover flex items-center gap-3 px-4 py-4 text-left">
          <span className="text-[18px] text-zinc-400">▸_</span>
          <span>
            <span className="block text-[13px] text-zinc-100">Terminal</span>
            <span className="block text-[11px] text-zinc-500">a fresh persistent shell (tmux) — survives reload</span>
          </span>
        </button>

        {detached.length > 0 && (
          <div>
            <div className="label mb-1.5">Reattach — still running</div>
            <div className="flex flex-col gap-1.5">
              {detached.map((s) => (
                <div key={s} className="group flex items-center frame">
                  <button className="flex flex-1 items-center gap-2 truncate px-3 py-2.5 text-left" onClick={() => onReattach(s)}>
                    <span className="text-zinc-500">↺</span>
                    <span className="truncate font-mono text-[11px] text-zinc-300">{s}</span>
                  </button>
                  <button className="icon-btn danger mr-1.5" title="kill session" onClick={() => onKill(s)}>✕</button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="label mb-1.5">Browser — preview a port</div>
          {exposedPorts.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {exposedPorts.map((p) => (
                <button key={p} className="frame frame-hover px-2.5 py-1 font-mono text-[11px] text-zinc-300" onClick={() => onBrowser(p)}>:{p}</button>
              ))}
            </div>
          )}
          <div className="flex gap-1.5">
            <input className="input h-10 flex-1 text-[13px]" inputMode="numeric" placeholder="port — e.g. 3000" value={port}
              onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ''))}
              onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
            <button className="btn-secondary h-10 px-3" onClick={submit}>Open</button>
          </div>
        </div>
      </div>
    </div>
  );
}
