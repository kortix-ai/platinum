'use client';

// Minimal file browser for the box — breadcrumb + list, click a folder to navigate.
// Read-only for now (browse what's there). Quiet: no per-row borders, hover only.

import React, { useEffect, useState } from 'react';
import { listDir, type DirEntry } from './lib';

const human = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} K` : `${(n / 1048576).toFixed(1)} M`;

export function FileBrowser({ sandboxId }: { sandboxId: string }) {
  const [path, setPath] = useState('/root');
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let cancel = false; setErr(null); setEntries(null);
    listDir(sandboxId, path)
      .then((e) => { if (!cancel) setEntries(e); })
      .catch((ex: any) => { if (!cancel) { if (path !== '/' && ex?.status === 404) setPath('/'); else setErr(ex?.status === 409 ? 'sandbox not running' : ex?.status === 404 ? 'not found' : 'error'); } });
    return () => { cancel = true; };
  }, [sandboxId, path]);

  const parts = path.split('/').filter(Boolean);

  return (
    <div className="flex min-h-0 flex-1 flex-col border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)]">
      {/* breadcrumb — the panel's own header carries the section label */}
      <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--tb-border,#212126)] px-2.5 text-[11px] tabs-scroll">
        <span className="mr-2 shrink-0 text-[10px] uppercase tracking-[0.18em] text-[var(--tb-dim,#a1a1aa)]">Files</span>
        <button className="text-[var(--tb-mut,#6b6b72)] hover:text-[var(--tb-fg,#e4e4e7)]" onClick={() => setPath('/')}>/</button>
        {parts.map((p, i) => (
          <React.Fragment key={i}>
            {i > 0 && <span className="text-[var(--tb-mut,#6b6b72)]">/</span>}
            <button className="truncate text-[var(--tb-dim,#a1a1aa)] hover:text-[var(--tb-fg,#e4e4e7)]" onClick={() => setPath('/' + parts.slice(0, i + 1).join('/'))}>{p}</button>
          </React.Fragment>
        ))}
      </div>
      {/* list */}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {err && <div className="px-3 py-6 text-center text-[12px] text-[var(--tb-mut,#6b6b72)]">{err}</div>}
        {!err && !entries && <div className="px-3 py-6 text-center text-[12px] text-[var(--tb-mut,#6b6b72)]">loading…</div>}
        {entries && entries.length === 0 && <div className="px-3 py-6 text-center text-[12px] text-[var(--tb-mut,#6b6b72)]">empty</div>}
        {entries?.map((e) => (
          <div key={e.name}
            className={'flex items-center gap-2 px-3 py-1 text-[12px] ' + (e.is_dir ? 'cursor-pointer hover:bg-[var(--tb-hover,#ffffff14)]' : '')}
            onClick={() => e.is_dir && setPath((path === '/' ? '' : path) + '/' + e.name)}>
            <span className={'w-3.5 shrink-0 ' + (e.is_dir ? 'text-[var(--tb-dim,#a1a1aa)]' : 'text-[var(--tb-mut,#6b6b72)]')}>{e.is_dir ? '▸' : '·'}</span>
            <span className={'flex-1 truncate ' + (e.is_dir ? 'text-[var(--tb-fg,#e4e4e7)]' : 'text-[var(--tb-dim,#a1a1aa)]')}>{e.name}{e.is_dir ? '/' : ''}</span>
            {!e.is_dir && <span className="shrink-0 tabular-nums text-[10px] text-[var(--tb-mut,#6b6b72)]">{human(e.size)}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
