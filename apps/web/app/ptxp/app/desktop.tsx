'use client';

// Desktop: your home volume, shown as a desktop. It opens on /Desktop; the
// breadcrumb climbs to the rest of home. Icon grid, double-click (tap, on touch)
// into folders, a preview for text / images / Markdown, download, drag-and-drop
// upload, new folder. Dotfiles hide by default — home is full of them.
// The volume files API and the upload protocol are the dashboard's (lib/volumes).

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import {
  VOL_PREVIEW_TEXT_BYTES, collectDrop, fmtVolBytes, hashChunks, joinVolPath, looksBinary, normalizeVolPath,
  planBatches, previewKind, uploadPlan, volBase, volErrorText, volFileUrl, type HashedItem, type UploadPhase,
} from '@/lib/volumes';
import { type Entry, errText, listDir, volApi, fmtWhen, INSTALL_CMD } from './lib';
import { Markdown } from './markdown';
import { Button } from '@/components/ui/button';
import { Confirm, CopyCmd, Dots, ErrorLine, Glyph, Label, Sheet, cx } from './ui';

const DESKTOP = '/Desktop';
const MD_RE = /\.(md|markdown|mdx)$/i;
const IMG_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;

function useTouch() {
  const [t, setT] = useState(false);
  useEffect(() => { setT(window.matchMedia('(hover: none)').matches); }, []);
  return t;
}

export function DesktopSection({ vol }: { vol: string }) {
  const touch = useTouch();
  const [cwd, setCwd] = useState(DESKTOP);
  const [rows, setRows] = useState<Entry[] | null>(null);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState<'volume' | 'dir' | null>(null);
  const [dots, setDots] = useState(() => { try { return localStorage.getItem('pt.x.dotfiles') === '1'; } catch { return false; } });
  const [sel, setSel] = useState<string | null>(null);
  const [preview, setPreview] = useState<Entry | null>(null);
  const [prog, setProg] = useState<UploadPhase | null>(null);
  const [drag, setDrag] = useState(false);
  const [mkdir, setMkdir] = useState(false);
  const depth = useRef(0);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const seq = useRef(0);

  useEffect(() => { try { localStorage.setItem('pt.x.dotfiles', dots ? '1' : '0'); } catch {} }, [dots]);

  const load = useCallback(async (dir: string, quiet = false) => {
    const my = ++seq.current;
    if (!quiet) setRows(null);
    try {
      const r = await listDir(vol, dir);
      if (my !== seq.current) return;
      setRows(r); setErr(''); setMissing(null);
    } catch (e: any) {
      if (my !== seq.current) return;
      const code = e?.body?.code;
      if (code === 'volume_not_found' || (e?.status === 404 && !code)) { setMissing('volume'); setRows([]); return; }
      // A Desktop that was never made is an empty desktop, not an error.
      if (code === 'path_not_found' || code === 'not_a_directory') {
        if (dir === DESKTOP) { setMissing('dir'); setRows([]); setErr(''); return; }
        setCwd(DESKTOP); return;
      }
      setErr(volErrorText(e)); setRows([]);
    }
  }, [vol]);
  useEffect(() => { setSel(null); load(cwd); }, [cwd, load]);

  const shown = useMemo(() => (rows || [])
    .filter((e) => !(e.path === '/lost+found' && e.type === 'dir'))
    .filter((e) => dots || !volBase(e.path).startsWith('.'))
    .sort((a, b) => (Number(b.type === 'dir') - Number(a.type === 'dir')) || volBase(a.path).localeCompare(volBase(b.path), undefined, { numeric: true })),
  [rows, dots]);
  const hiddenCount = (rows || []).filter((e) => volBase(e.path).startsWith('.')).length;

  const open = (e: Entry) => {
    if (e.type === 'dir') setCwd(e.path);
    else if (e.type === 'file') setPreview(e);
  };

  // ── upload (the dashboard's missing-blocks protocol) ──
  const busy = !!prog;
  const upload = async (list: { file: File; rel: string }[], dirs: string[] = []) => {
    if (busy || (!list.length && !dirs.length)) return;
    const base = cwd;
    try {
      const hashed: HashedItem[] = [];
      setProg({ phase: 'hashing', done: 0, total: list.length });
      for (const it of list) {
        hashed.push({ file: it.file, path: joinVolPath(base, it.rel), blocks: await hashChunks(it.file) });
        setProg({ phase: 'hashing', done: hashed.length, total: list.length });
      }
      const batches = planBatches(hashed);
      if (!batches.length) batches.push([]);
      let overwrite = false;
      for (let i = 0; i < batches.length; i++) {
        try {
          await uploadPlan(volApi, vol, batches[i], i === 0 ? dirs.map((d) => joinVolPath(base, d)) : [], overwrite, setProg);
        } catch (e: any) {
          if (!overwrite && e?.body?.code === 'path_exists') {
            const paths: string[] = e.body.paths || (e.body.path ? [e.body.path] : []);
            if (!window.confirm(`Replace ${paths.length === 1 ? volBase(paths[0]) : `${paths.length} existing files`}? The old versions stay in the volume history.`)) { toast.info('Upload cancelled'); return; }
            overwrite = true; i--; continue;
          }
          throw e;
        }
      }
      toast.success(list.length ? `Uploaded ${list.length} file${list.length === 1 ? '' : 's'}` : `Created ${dirs.join(', ')}`);
      load(base, true);
    } catch (e) { toast.error(volErrorText(e)); }
    finally { setProg(null); }
  };
  const has = (e: React.DragEvent) => Array.from(e.dataTransfer?.types || []).includes('Files');
  const dnd = missing === 'volume' ? {} : {
    onDragEnter: (e: React.DragEvent) => { if (!has(e)) return; e.preventDefault(); depth.current++; setDrag(true); },
    onDragOver: (e: React.DragEvent) => { if (has(e)) e.preventDefault(); },
    onDragLeave: () => { depth.current = Math.max(0, depth.current - 1); if (!depth.current) setDrag(false); },
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault(); depth.current = 0; setDrag(false);
      try { const { files, dirs } = await collectDrop(e.dataTransfer); upload(files, dirs); }
      catch (x: any) { toast.error(String(x?.message || x)); }
    },
  };

  if (missing === 'volume') {
    return (
      <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-5 py-12 sm:px-10">
        <Label>No home yet</Label>
        <p className="mt-3 max-w-lg text-[14px] leading-relaxed text-[var(--x-dim)]">
          Your home volume <code className="text-[var(--x-fg)]">{vol}</code> appears the first time you run <code className="text-[var(--x-fg)]">ptxp</code>. Your Desktop lives there.
        </p>
        <CopyCmd cmd={INSTALL_CMD} className="mt-6 max-w-xl" />
      </div>
    );
  }

  // breadcrumb: "home" is the volume root
  const parts = normalizeVolPath(cwd).split('/').filter(Boolean);
  const crumbs = [{ label: 'home', path: '/' }, ...parts.map((p, i) => ({ label: p, path: '/' + parts.slice(0, i + 1).join('/') }))];

  return (
    <div className="relative flex min-h-[420px] flex-col border border-[var(--x-line)] bg-[var(--x-panel)]" {...dnd}>
      <input ref={fileInput} type="file" multiple className="hidden" onChange={(e) => {
        upload(Array.from(e.target.files || []).map((f) => ({ file: f, rel: f.name }))); e.target.value = '';
      }} />
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--x-line)] px-3 py-2">
        <Button variant="ghost" size="sm" icon aria-label="Up" title="Up" disabled={cwd === '/'} onClick={() => setCwd(normalizeVolPath(cwd + '/..'))}>{Glyph.up(14)}</Button>
        <nav className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[12px]" aria-label="folder path" style={{ scrollbarWidth: 'none' }}>
          {crumbs.map((c, i) => (
            <React.Fragment key={c.path}>
              {i > 0 && <span className="text-[var(--x-faint)]">/</span>}
              <button onClick={() => setCwd(c.path)} disabled={i === crumbs.length - 1}
                className={cx('whitespace-nowrap px-1 py-0.5', i === crumbs.length - 1 ? 'text-[var(--x-fg)]' : 'text-[var(--x-mut)] hover:text-[var(--x-fg)]')}>{c.label}</button>
            </React.Fragment>
          ))}
        </nav>
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" className={cx(dots && '!text-[var(--x-fg)]')} title={dots ? 'Hide dotfiles' : 'Show dotfiles'} onClick={() => setDots((d) => !d)}>
            {Glyph.eye(14)}<span className="hidden sm:inline">.files{!dots && hiddenCount ? ` (${hiddenCount})` : ''}</span>
          </Button>
          <Button variant="ghost" size="sm" icon aria-label="New folder" title="New folder" disabled={busy} onClick={() => setMkdir(true)}>{Glyph.plus(14)}</Button>
          <Button variant="ghost" size="sm" icon aria-label="Upload files" title="Upload files" disabled={busy} onClick={() => fileInput.current?.click()}>{Glyph.upload(14)}</Button>
          <Button variant="ghost" size="sm" icon aria-label="Refresh" title="Refresh" disabled={busy} onClick={() => load(cwd)}>{Glyph.refresh(14)}</Button>
        </div>
      </div>

      {prog && (
        <div className="border-b border-[var(--x-line)] px-4 py-2 text-[11px] text-[var(--x-mut)]" role="status">
          {prog.phase === 'hashing' ? `Reading ${prog.done} of ${prog.total}` : prog.phase === 'planning' ? 'Checking what home already has' : prog.phase === 'uploading' ? `Sending ${prog.done} of ${prog.total} blocks · ${fmtVolBytes(prog.bytes ?? 0)}` : 'Saving'}
          <div className="mt-1.5 h-px bg-[var(--x-line)]"><div className="h-px bg-[var(--x-fg)] transition-[width]" style={{ width: prog.total ? `${(prog.done / prog.total) * 100}%` : '100%' }} /></div>
        </div>
      )}
      {err && <div className="p-3"><ErrorLine onRetry={() => load(cwd)}>{err}</ErrorLine></div>}

      <div className="min-h-0 flex-1 overflow-y-auto p-3 sm:p-5" onClick={(e) => { if (e.target === e.currentTarget) setSel(null); }}>
        {rows === null ? (
          <div className="flex h-48 items-center justify-center"><Dots label="opening" /></div>
        ) : shown.length === 0 && !err ? (
          <div className="flex h-56 flex-col items-center justify-center gap-2 text-center">
            <div className="text-[var(--x-faint)]">{Glyph.folder(40)}</div>
            <div className="text-[13px] text-[var(--x-dim)]">{cwd === DESKTOP ? 'Your Desktop is empty.' : 'This folder is empty.'}</div>
            <div className="max-w-xs text-[11px] leading-relaxed text-[var(--x-mut)]">
              {touch ? 'Upload files with the arrow above.' : 'Drop files here. Anything a box writes to ~/Desktop shows up here too.'}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-1 sm:grid-cols-[repeat(auto-fill,minmax(104px,1fr))]">
            {shown.map((e) => {
              const name = volBase(e.path);
              const isDir = e.type === 'dir';
              const icon = isDir ? Glyph.folder(38) : e.type === 'symlink' ? Glyph.link(38) : IMG_RE.test(name) ? Glyph.image(38) : previewKind(name, e.size ?? 0) === 'text' ? Glyph.text(38) : Glyph.file(38);
              return (
                <button key={e.path} title={`${name}${isDir ? '' : ' · ' + fmtVolBytes(e.size)}${e.mtime ? ' · ' + fmtWhen(e.mtime) : ''}`}
                  onClick={() => (touch ? open(e) : setSel(e.path))} onDoubleClick={() => open(e)}
                  onKeyDown={(k) => { if (k.key === 'Enter') open(e); }}
                  className={cx('flex min-w-0 flex-col items-center gap-1.5 px-1 py-3 text-center outline-none',
                    sel === e.path ? 'bg-[var(--x-select)]' : 'hover:bg-[var(--x-raise)] focus-visible:bg-[var(--x-raise)]')}>
                  <span className={cx(isDir ? 'text-[var(--x-dim)]' : 'text-[var(--x-mut)]', name.startsWith('.') && 'opacity-50')}>{icon}</span>
                  <span className={cx('line-clamp-2 w-full break-all text-[11px] leading-tight', sel === e.path ? 'text-[var(--x-fg)]' : 'text-[var(--x-dim)]')}>{name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {drag && (
        <div className="pointer-events-none absolute inset-2 z-10 flex flex-col items-center justify-center gap-1 border border-dashed border-[var(--x-dim)] bg-[var(--x-bg)]/85">
          <div className="text-[14px] text-[var(--x-fg)]">Drop to upload</div>
          <div className="text-[11px] text-[var(--x-mut)]">to {cwd}</div>
        </div>
      )}

      {mkdir && (
        <Confirm title="New folder" confirmLabel="Create" onClose={() => setMkdir(false)}
          input={{ label: `In ${cwd}`, placeholder: 'notes', validate: (s) => (!s.trim() ? 'Enter a name.' : /[/\0]/.test(s) ? 'A name cannot contain /.' : ['.', '..'].includes(s.trim()) ? 'Pick another name.' : null) }}
          action={async (n) => { await upload([], [n]); }} />
      )}
      {preview && <Preview vol={vol} entry={preview} onClose={() => setPreview(null)} />}
    </div>
  );
}

function Preview({ vol, entry, onClose }: { vol: string; entry: Entry; onClose: () => void }) {
  const name = volBase(entry.path);
  const kind = previewKind(name, entry.size ?? 0);
  const md = MD_RE.test(name);
  const [st, setSt] = useState<{ text?: string; img?: string; binary?: boolean; err?: string } | null>(null);
  const [raw, setRaw] = useState(false);
  useEffect(() => {
    let alive = true, url = '';
    (async () => {
      if (!kind) { setSt({}); return; }
      try {
        const image = kind === 'image';
        const r = await fetch(volFileUrl(vol, entry.path), { credentials: 'include', headers: image || !entry.size ? {} : { Range: `bytes=0-${VOL_PREVIEW_TEXT_BYTES - 1}` } });
        if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { body: await r.json().catch(() => null) });
        if (image) { url = URL.createObjectURL(await r.blob()); if (alive) setSt({ img: url }); return; }
        const bytes = new Uint8Array(await r.arrayBuffer()).subarray(0, VOL_PREVIEW_TEXT_BYTES);
        if (looksBinary(bytes)) { if (alive) setSt({ binary: true }); return; }
        if (alive) setSt({ text: new TextDecoder('utf-8', { fatal: false }).decode(bytes) });
      } catch (e) { if (alive) setSt({ err: errText(e) }); }
    })();
    return () => { alive = false; if (url) URL.revokeObjectURL(url); };
  }, [vol, entry.path, entry.size, kind]);
  const truncated = st?.text != null && (entry.size ?? 0) > VOL_PREVIEW_TEXT_BYTES;
  return (
    <Sheet wide title={name} subtitle={`${entry.path} · ${fmtVolBytes(entry.size)}${entry.mtime ? ' · ' + fmtWhen(entry.mtime) : ''}`} onClose={onClose}
      footer={<>
        {md && st?.text != null && <Button variant="ghost" size="sm" className="mr-auto" onClick={() => setRaw((r) => !r)}>{raw ? 'Rendered' : 'Source'}</Button>}
        <a className="btn-secondary gap-1.5 text-[12px]" href={volFileUrl(vol, entry.path)} download={name}>{Glyph.download(14)} Download</a>
        <Button variant="primary" onClick={onClose}>Close</Button>
      </>}>
      {st === null ? <div className="flex h-60 items-center justify-center"><Dots /></div>
        : st.err ? <ErrorLine>{st.err}</ErrorLine>
        : st.img ? (
          <div className="flex min-h-[200px] items-center justify-center bg-[var(--x-sunk)] p-3">
            {/* eslint-disable-next-line @next/next/no-img-element -- a blob URL of the user's own file */}
            <img src={st.img} alt={name} className="max-w-full object-contain" style={{ maxHeight: '64vh' }} />
          </div>
        ) : st.text != null ? (
          <>
            {md && !raw ? <div className="mx-auto max-w-2xl"><Markdown text={st.text} /></div>
              : <pre className="overflow-auto whitespace-pre bg-[var(--x-sunk)] p-3 text-[12px] leading-[1.55] text-[var(--x-dim)]" style={{ maxHeight: '64vh' }}>{st.text || ' '}</pre>}
            {truncated && <div className="mt-2 text-[11px] text-[var(--x-mut)]">Showing the first {fmtVolBytes(VOL_PREVIEW_TEXT_BYTES)}. Download it for the rest.</div>}
          </>
        ) : (
          <div className="py-12 text-center text-[12px] text-[var(--x-mut)]">{st.binary ? 'A binary file. Download it to open it.' : 'No preview for this file. Download it to open it.'}</div>
        )}
    </Sheet>
  );
}
