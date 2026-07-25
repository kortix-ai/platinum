'use client';

// The "+" popover. Three ways to open a tab:
//  - New terminal (fresh tmux session)
//  - Reattach a DETACHED session — one that's still alive in the box (tmux) but not
//    shown here (e.g. you closed the tab or opened on another device). Persistence UX.
//  - Browser → port (exposed ports suggested; or type any port)

import React, { useState } from 'react';

export function NewTabMenu({
  detached, onNewTerminal, onReattach, onKill, exposedPorts, onNewBrowser, onClose,
}: {
  detached: string[];
  onNewTerminal: () => void;
  onReattach: (session: string) => void;
  onKill: (session: string) => void;
  exposedPorts: number[];
  onNewBrowser: (port: number) => void;
  onClose: () => void;
}) {
  const [port, setPort] = useState('');
  const submitPort = () => { const p = parseInt(port, 10); if (p >= 1 && p <= 65535) { onNewBrowser(p); onClose(); } };

  return (
    <>
      <div className="fixed inset-0 z-40" onClick={onClose} />
      <div className="absolute left-0 top-9 z-50 w-64 border border-zinc-800 bg-zinc-950 py-1 text-[12px] shadow-xl">
        <button className="flex w-full items-center gap-2 px-3 py-2 text-left text-zinc-200 hover:bg-zinc-900"
          onClick={() => { onNewTerminal(); onClose(); }}>
          <span className="text-zinc-500">▸_</span> New terminal
        </button>

        {detached.length > 0 && (
          <div className="border-t border-zinc-900 py-1">
            <div className="label px-3 pb-1 pt-1">detached — still running</div>
            {detached.map((s) => (
              <div key={s} className="group flex items-center hover:bg-zinc-900">
                <button className="flex-1 truncate px-3 py-1.5 text-left font-mono text-[11px] text-zinc-300"
                  onClick={() => { onReattach(s); onClose(); }} title="reattach">↺ {s}</button>
                <button className="icon-btn danger mr-1 opacity-0 group-hover:opacity-100" title="kill session"
                  onClick={() => onKill(s)}>✕</button>
              </div>
            ))}
          </div>
        )}

        <div className="border-t border-zinc-900 px-3 py-2">
          <div className="label pb-1.5">Browser → port</div>
          {exposedPorts.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1">
              {exposedPorts.map((p) => (
                <button key={p} className="border border-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300 hover:bg-zinc-900"
                  onClick={() => { onNewBrowser(p); onClose(); }}>:{p}</button>
              ))}
            </div>
          )}
          <div className="flex gap-1.5">
            <input className="input h-8 flex-1" inputMode="numeric" placeholder="port e.g. 3000" value={port}
              onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ''))}
              onKeyDown={(e) => { if (e.key === 'Enter') submitPort(); }} />
            <button className="btn-secondary h-8 px-2" onClick={submitPort}>open</button>
          </div>
        </div>
      </div>
    </>
  );
}
