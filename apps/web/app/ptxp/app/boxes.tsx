'use client';

// Boxes: every box on your home, as cards. Start/stop, open a terminal, its
// listening ports, rename (in place, on the card), fork, resize (cpu/ram only —
// a root-volume box keeps its disk size), delete. The list comes from the page's
// poll; every action refreshes it.

import React, { useEffect, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import {
  type Box, INSTALL_CMD, NAME_MAX, TRANSIENT, boxNameError, deleteBox, errText, fmtRam, fmtSince, forkBox,
  renameBox, resizeBox, startBox, stateTone, stopBox, BOX_PREFIX,
} from './lib';
import { Confirm, CopyCmd, Glyph, Label, Sheet, cx } from './ui';
import { PortsPanel } from './ports';
import { Button } from '@/components/ui/button';

const CPU_STEPS = [1, 2, 4, 8, 16];
const RAM_STEPS = [1024, 2048, 4096, 8192, 16384, 32768];

export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const iv = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(iv); }, [ms]);
  return now;
}

export function BoxesSection({ boxes, onChanged, onTerminal }: {
  boxes: Box[]; onChanged: () => void; onTerminal: (b: Box) => void;
}) {
  const now = useNow(1000);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [forkOf, setForkOf] = useState<Box | null>(null);
  const [resizeOf, setResizeOf] = useState<Box | null>(null);
  const [deleteOf, setDeleteOf] = useState<Box | null>(null);
  const [portsOf, setPortsOf] = useState<Record<string, boolean>>({});
  // Renames: the new name shows at once (optimistic) until the poll has it;
  // a refused one goes back and says why on the card.
  const [names, setNames] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [renameErr, setRenameErr] = useState<Record<string, { name: string; error: string }>>({});
  useEffect(() => {
    setNames((m) => {
      const left = Object.fromEntries(Object.entries(m).filter(([id, n]) => boxes.some((b) => b.id === id && b.name !== n)));
      return Object.keys(left).length === Object.keys(m).length ? m : left;
    });
  }, [boxes]);
  const shown = boxes.map((b) => (names[b.id] ? { ...b, name: names[b.id], sandboxName: BOX_PREFIX + names[b.id] } : b));
  const rename = async (b: Box, to: string) => {
    setEditing(null);
    if (to === b.name) return;
    setNames((m) => ({ ...m, [b.id]: to }));
    setRenameErr((m) => { const n = { ...m }; delete n[b.id]; return n; });
    mark(b.id, 'renaming');
    try {
      await renameBox(b, to);
    } catch (e) {
      setNames((m) => { const n = { ...m }; delete n[b.id]; return n; });
      setRenameErr((m) => ({ ...m, [b.id]: { name: to, error: errText(e) } }));
    } finally { mark(b.id, null); onChanged(); }
  };

  const mark = (id: string, s: string | null) => setBusy((b) => { const n = { ...b }; if (s) n[id] = s; else delete n[id]; return n; });
  const run = async (b: Box, label: string, fn: () => Promise<unknown>, done?: string) => {
    mark(b.id, label);
    try { await fn(); if (done) toast.success(done); } catch (e) { toast.error(errText(e)); }
    finally { mark(b.id, null); onChanged(); }
  };

  if (!boxes.length) return <EmptyBoxes />;

  return (
    <div>
      <div className="grid grid-cols-1 gap-px border border-[var(--x-line)] bg-[var(--x-line)] md:grid-cols-2 xl:grid-cols-3">
        {shown.map((b) => {
          const step = busy[b.id];
          const failed = renameErr[b.id];
          const running = b.state === 'running';
          const stopped = b.state === 'stopped' || b.state === 'archived' || b.state === 'failed-start';
          const moving = TRANSIENT.includes(b.state);
          return (
            <article key={b.id} className="group relative flex min-w-0 flex-col bg-[var(--x-panel)] p-5 transition-colors hover:bg-[var(--x-raise)]">
              <div className="flex items-start gap-3">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className={cx('inline-block h-2 w-2 shrink-0', stateTone(b.state))} />
                  {editing === b.id ? (
                    <NameInput box={b} initial={failed?.name ?? b.name} taken={shown.map((x) => x.name)}
                      onSave={(to) => rename(b, to)} onCancel={() => setEditing(null)} />
                  ) : (
                    <h3 className="truncate text-[20px] font-light tracking-tight text-[var(--x-fg)]" title="Double-click to rename"
                      onDoubleClick={() => { if (!step) setEditing(b.id); }}>{b.name}</h3>
                  )}
                </div>
                <div className="-mr-1.5 -mt-0.5 flex shrink-0 items-center">
                  <Button variant="ghost" size="sm" icon title="Rename" aria-label={`Rename ${b.name}`} disabled={!!step || editing === b.id} onClick={() => setEditing(b.id)}>{Glyph.pencil(15)}</Button>
                  <Button variant="ghost" size="sm" icon aria-label="Fork into a new box" title="Fork into a new box" disabled={!!step} onClick={() => setForkOf(b)}>{Glyph.fork(15)}</Button>
                  <Button variant="ghost" size="sm" icon aria-label="Resize cpu / ram" title="Resize cpu / ram" disabled={!!step || moving} onClick={() => setResizeOf(b)}>{Glyph.resize(15)}</Button>
                  <Button variant="danger-ghost" size="sm" icon aria-label="Delete box" title="Delete box" disabled={!!step} onClick={() => setDeleteOf(b)}>{Glyph.trash(15)}</Button>
                  <a href={`/tabs?id=${encodeURIComponent(b.id)}`} target="_blank" rel="noopener" title="Open the full Tabs workspace"
                    className="icon-btn">{Glyph.external(14)}</a>
                </div>
              </div>
              {failed && editing !== b.id && (
                <div className="mt-2 flex items-start gap-2 border border-red-900/60 bg-red-950/20 px-2.5 py-1.5 text-[11px] text-red-300" role="alert">
                  <span className="min-w-0 flex-1 break-words">Could not rename to {failed.name}: {failed.error}</span>
                  <button className="shrink-0 text-red-300/80 hover:text-red-200" onClick={() => setEditing(b.id)}>Edit</button>
                  <button className="shrink-0 text-red-300/80 hover:text-red-200" aria-label="Dismiss"
                    onClick={() => setRenameErr((m) => { const n = { ...m }; delete n[b.id]; return n; })}>✕</button>
                </div>
              )}
              <div className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px] text-[var(--x-mut)]">
                <span className="uppercase tracking-[0.18em]">{step || b.state}</span>
                {running && b.startedAt && <span>· up {fmtSince(b.startedAt, now)}</span>}
                {b.region && <span>· {b.region}</span>}
              </div>

              <dl className="mt-5 grid grid-cols-3 border-y border-[var(--x-line)] py-3 text-center">
                {[['cpu', `${b.cpu}`, 'vCPU'], ['ram', fmtRam(b.ramMb), ''], ['disk', `${b.diskGb} GB`, '']].map(([k, v, u]) => (
                  <div key={k} className="min-w-0">
                    <dt className="text-[9px] uppercase tracking-[0.24em] text-[var(--x-mut)]">{k}</dt>
                    <dd className="mt-1 truncate text-[14px] tabular-nums text-[var(--x-fg)]">{v}{u && <span className="ml-1 text-[11px] text-[var(--x-mut)]">{u}</span>}</dd>
                  </div>
                ))}
              </dl>

              <div className="mt-1 truncate text-[10px] text-[var(--x-faint)]" title={b.id}>{b.sandboxName} · {b.id}{b.unlabelled ? ' · fork, unlabelled' : ''}</div>

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <Button variant="primary" disabled={!!step} onClick={() => onTerminal(b)}>
                  {Glyph.term(14)} Terminal
                </Button>
                {stopped && (
                  <Button variant="secondary" disabled={!!step}
                    onClick={() => run(b, 'starting', () => startBox(b))}>{Glyph.play(12)} Start</Button>
                )}
                {running && (
                  <Button variant="secondary" disabled={!!step}
                    onClick={() => run(b, 'stopping', () => stopBox(b))}>{Glyph.stop(12)} Stop</Button>
                )}
                {running && (
                  <Button variant="secondary" className={cx(portsOf[b.id] && '!border-[var(--x-dim)] !text-[var(--x-fg)]')}
                    aria-expanded={!!portsOf[b.id]} onClick={() => setPortsOf((p) => ({ ...p, [b.id]: !p[b.id] }))}>Ports</Button>
                )}
                {moving && !step && <span className="text-[11px] text-[var(--x-mut)]">working…</span>}
              </div>
              {running && portsOf[b.id] && <PortsPanel box={b} />}
            </article>
          );
        })}
      </div>

      <p className="mt-4 text-[11px] leading-relaxed text-[var(--x-mut)]">
        Every box mounts the same home, so your logins, settings and Desktop follow you. Code lives on each box&apos;s own disk at <code className="text-[var(--x-dim)]">/work</code>.
      </p>

      {forkOf && (
        <Confirm title={`Fork ${forkOf.name}`} confirmLabel="Fork"
          body={'A new box from this one’s disk, on the same home. It boots fresh: running processes do not carry over.'}
          input={{ label: 'New box name', prefix: BOX_PREFIX, placeholder: `${forkOf.name}-2`, initial: `${forkOf.name}-2`, validate: (s) => boxNameError(s, boxes.map((x) => x.name)) }}
          action={async (name) => {
            const b = forkOf;
            mark(b.id, 'forking');
            try {
              await forkBox(b, name, (s) => mark(b.id, s.toLowerCase()));
              toast.success(`Forked ${b.name} into ${name}`);
            } finally { mark(b.id, null); onChanged(); }
          }}
          onClose={() => setForkOf(null)} />
      )}
      {resizeOf && <ResizeSheet box={resizeOf} onClose={() => setResizeOf(null)} onDone={onChanged} mark={mark} />}
      {deleteOf && (
        <Confirm title={`Delete ${deleteOf.name}?`} confirmLabel="Delete box" danger
          body={`This deletes the box and its own disk (/work: repositories, builds, caches). Your home volume stays, with everything in it.\n\nType the box name to confirm.`}
          input={{ label: 'Box name', placeholder: deleteOf.name, validate: (s) => (s.trim() === deleteOf.name ? null : 'Type the name exactly.') }}
          action={async () => { await deleteBox(deleteOf); toast.success(`Deleted ${deleteOf.name}`); onChanged(); }}
          onClose={() => setDeleteOf(null)} />
      )}
    </div>
  );
}

/** The name, edited in place on its card: Enter saves, Esc (or leaving it unchanged) cancels. */
function NameInput({ box, initial, taken, onSave, onCancel }: {
  box: Box; initial: string; taken: string[]; onSave: (name: string) => void; onCancel: () => void;
}) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const invalid = boxNameError(v, taken, box.name);
  const finish = (f: () => void) => { if (!done.current) { done.current = true; f(); } };
  const save = () => { const n = v.trim(); if (n === box.name) finish(onCancel); else if (!invalid) finish(() => onSave(n)); };
  return (
    <div className="min-w-0 flex-1">
      <input autoFocus value={v} maxLength={NAME_MAX} onChange={(e) => setV(e.target.value)} onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') finish(onCancel); }}
        onBlur={() => { if (v.trim() === box.name || invalid) finish(onCancel); else save(); }}
        aria-label={`New name for ${box.name}`} aria-invalid={!!invalid} spellCheck={false} autoCapitalize="off" autoCorrect="off"
        className="w-full min-w-0 border-b border-[var(--x-dim)] bg-transparent text-[20px] font-light tracking-tight text-[var(--x-fg)] outline-none focus:outline-none" style={{ outline: 'none' }} />
      {invalid && v.trim() !== box.name && <div className="mt-1 text-[11px] text-amber-300/90">{invalid}</div>}
    </div>
  );
}

function Seg({ value, opts, fmt, onPick, disabled }: { value: number; opts: number[]; fmt: (n: number) => string; onPick: (n: number) => void; disabled?: boolean }) {
  return (
    <div className={cx('grid grid-cols-3 gap-px border border-[var(--x-line)] bg-[var(--x-line)]', opts.length === 5 ? 'sm:grid-cols-5' : 'sm:grid-cols-6')}>
      {opts.map((o) => (
        <button key={o} onClick={() => onPick(o)} disabled={disabled}
          className={cx('h-9 text-[12px] tabular-nums', o === value ? 'bg-[var(--x-fg)] text-[var(--x-bg)]' : 'bg-[var(--x-sunk)] text-[var(--x-dim)] hover:text-[var(--x-fg)]')}>
          {fmt(o)}
        </button>
      ))}
    </div>
  );
}

function ResizeSheet({ box, onClose, onDone, mark }: { box: Box; onClose: () => void; onDone: () => void; mark: (id: string, s: string | null) => void }) {
  const [cpu, setCpu] = useState(box.cpu);
  const [ram, setRam] = useState(box.ramMb);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const same = cpu === box.cpu && ram === box.ramMb;
  const go = async () => {
    setBusy(true); setErr('');
    try {
      await resizeBox(box, cpu, ram, (s) => mark(box.id, s.toLowerCase()));
      toast.success(`${box.name}: ${cpu} vCPU · ${fmtRam(ram)}`);
      onClose();
    } catch (e) { setErr(errText(e)); }
    finally { setBusy(false); mark(box.id, null); onDone(); }
  };
  return (
    <Sheet title={`Resize ${box.name}`} subtitle={`now ${box.cpu} vCPU · ${fmtRam(box.ramMb)} · ${box.diskGb} GB disk`} onClose={() => { if (!busy) onClose(); }}
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={go} disabled={busy || same}>{busy ? 'Resizing…' : box.state === 'running' ? 'Stop, resize, start' : 'Resize and start'}</Button>
      </>}>
      <Label className="mb-2">vCPU</Label>
      <Seg value={cpu} opts={CPU_STEPS} fmt={String} onPick={setCpu} disabled={busy} />
      <Label className="mb-2 mt-5">Memory</Label>
      <Seg value={ram} opts={RAM_STEPS} fmt={fmtRam} onPick={setRam} disabled={busy} />
      <p className="mt-5 text-[12px] leading-relaxed text-[var(--x-mut)]">
        {box.state === 'running' ? 'The box stops, resizes and boots again. Files survive; running processes do not. ' : 'The box boots at the new size. '}
        Disk stays {box.diskGb} GB: a box&apos;s disk is a volume, and its size is fixed.
      </p>
      {err && <div className="mt-4 border border-red-900/60 bg-red-950/20 px-3 py-2 text-[12px] text-red-300">{err}</div>}
    </Sheet>
  );
}

export function EmptyBoxes() {
  return (
    <div className="border border-[var(--x-line)] bg-[var(--x-panel)] px-5 py-12 sm:px-10 sm:py-16">
      <Label>No box yet</Label>
      <h3 className="mt-3 max-w-xl text-[24px] font-light leading-tight tracking-tight text-[var(--x-fg)] sm:text-[30px]">
        One command moves your machine to the cloud.
      </h3>
      <p className="mt-3 max-w-xl text-[13px] leading-relaxed text-[var(--x-dim)]">
        Run it in your terminal. <code className="text-[var(--x-fg)]">ptxp</code> finds your agent logins, git and cloud config,
        asks before it moves each one, boots your first box, and from then on every new terminal opens on it.
      </p>
      <CopyCmd cmd={INSTALL_CMD} className="mt-6 max-w-xl" />
      <ol className="mt-8 grid max-w-3xl grid-cols-1 gap-px border border-[var(--x-line)] bg-[var(--x-line)] sm:grid-cols-3">
        {[['01', 'Scan', 'Claude Code, Codex, opencode, pi, gh, git, AWS, SSH.'], ['02', 'Move', 'Each kind, with your yes. Straight to your home volume.'], ['03', 'Boot', 'Your box comes up. New terminals land on it.']].map(([n, t, d]) => (
          <li key={n} className="bg-[var(--x-panel)] p-4">
            <div className="text-[10px] tracking-[0.24em] text-[var(--x-mut)]">{n}</div>
            <div className="mt-2 text-[13px] text-[var(--x-fg)]">{t}</div>
            <div className="mt-1 text-[12px] leading-relaxed text-[var(--x-mut)]">{d}</div>
          </li>
        ))}
      </ol>
    </div>
  );
}
