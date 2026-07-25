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
    <div className="frame flex min-h-0 flex-col bg-black/20">
      {/* breadcrumb */}
      <div className="flex h-8 shrink-0 items-center gap-1 overflow-x-auto border-b border-zinc-900 px-2.5 text-[11px] tabs-scroll">
        <button className="text-zinc-500 hover:text-zinc-200" onClick={() => setPath('/')}>/</button>
        {parts.map((p, i) => (
          <React.Fragment key={i}>
            <span className="text-zinc-700">/</span>
            <button className="truncate text-zinc-400 hover:text-zinc-100" onClick={() => setPath('/' + parts.slice(0, i + 1).join('/'))}>{p}</button>
          </React.Fragment>
        ))}
      </div>
      {/* list */}
      <div className="min-h-0 flex-1 overflow-y-auto py-1">
        {err && <div className="px-3 py-6 text-center text-[12px] text-zinc-600">{err}</div>}
        {!err && !entries && <div className="px-3 py-6 text-center text-[12px] text-zinc-600">loading…</div>}
        {entries && entries.length === 0 && <div className="px-3 py-6 text-center text-[12px] text-zinc-700">empty</div>}
        {entries?.map((e) => (
          <div key={e.name}
            className={'flex items-center gap-2 px-3 py-1 text-[12px] ' + (e.is_dir ? 'cursor-pointer hover:bg-zinc-900/60' : '')}
            onClick={() => e.is_dir && setPath((path === '/' ? '' : path) + '/' + e.name)}>
            <span className={'w-3.5 shrink-0 ' + (e.is_dir ? 'text-zinc-400' : 'text-zinc-600')}>{e.is_dir ? '▸' : '·'}</span>
            <span className={'flex-1 truncate ' + (e.is_dir ? 'text-zinc-200' : 'text-zinc-400')}>{e.name}{e.is_dir ? '/' : ''}</span>
            {!e.is_dir && <span className="shrink-0 tabular-nums text-[10px] text-zinc-600">{human(e.size)}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
