'use client';

// A "new tab" is a full-pane CHOOSER dressed as a poster: dithered clouds behind a big
// hero, then the actions. LEGIBILITY BY CONSTRUCTION: everything below the hero sits
// on a SOLID panel with its label inside the panel's header row — no text-shadows, no
// floating labels fighting the dither (both were tried; the user vetoed shadows and
// the labels drowned). The hero is only the kicker + the big title: bold enough to
// read on any cloud. A slim MACHINE panel carries identity + specs (name · region ·
// state | vCPU · RAM · disk) — the one place to see what this box is.
// Ports re-scan every 4s while this pane is the visible tab.

import React, { useEffect, useState } from 'react';
import { listPorts } from './lib';
import { FileBrowser } from './file-browser';
import { DitherClouds, CloudScrim } from './dither-clouds';
import { stateDotColour, isBusyState } from '@/lib/sandbox-state';

const stateDot = (s?: string) => 'inline-block h-1.5 w-1.5 shrink-0 rounded-full ' + stateDotColour(s, 400);

const PANEL = 'border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)]';
const HEAD = 'flex h-8 items-center gap-2 border-b border-[var(--tb-border,#212126)] px-3 text-[10px] uppercase tracking-[0.18em] text-[var(--tb-dim,#a1a1aa)]';
const CARD = 'flex w-full items-center gap-3.5 border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-4 py-3.5 text-left transition-colors hover:border-[var(--tb-dim,#a1a1aa)] focus:outline-none focus-visible:border-[var(--tb-dim,#a1a1aa)]';
const CHIP = 'inline-flex items-center gap-2 border border-[var(--tb-border,#212126)] bg-[var(--tb-bg,#0a0a0c)] px-3 py-1.5 font-mono text-[12px] text-[var(--tb-fg,#e4e4e7)] transition-colors hover:border-[var(--tb-dim,#a1a1aa)]';
const KBD = 'ml-auto shrink-0 border border-[var(--tb-border,#212126)] px-1.5 py-0.5 text-[10px] text-[var(--tb-mut,#6b6b72)]';

const fmtGb = (mb?: number) => (mb == null ? null : mb % 1024 === 0 ? String(mb / 1024) : (mb / 1024).toFixed(1));

export function NewTabPane({
  sandboxId, state, name, region, spec, active, exposedPorts, detached, titles,
  onTerminal, onReattach, onKill, onBrowser, onStart, canStart = true,
}: {
  sandboxId: string;
  state?: string;
  name?: string;
  region?: string;
  spec?: { cpu?: number; ramMb?: number; diskGb?: number };
  active: boolean;
  exposedPorts: number[];
  detached: string[];
  titles: Record<string, { title: string; busy: boolean }>;
  onTerminal: () => void;
  onReattach: (session: string) => void;
  onKill: (session: string) => void;
  onBrowser: (port: number) => void;
  onStart: () => Promise<unknown>;
  /** startVerb(sandbox) found a start for this state (lost, a never-ran failed-start, deleted: none). */
  canStart?: boolean;
}) {
  const running = state === 'running';
  const transition = isBusyState(state);
  const [live, setLive] = useState<number[] | null>(null); // ports LISTENING in the box (null = scanning)
  const [port, setPort] = useState('');
  const [starting, setStarting] = useState(false); // Start clicked; the 5s state poll hasn't caught up yet
  const [startErr, setStartErr] = useState(false);
  const [armKill, setArmKill] = useState<string | null>(null); // detached session armed for a 2nd kill tap

  useEffect(() => {
    if (!active || !running) { if (!running) setLive(null); return; }
    let stop = false;
    const scan = () => listPorts(sandboxId)
      .then((p) => { if (!stop) setLive(p); })
      .catch(() => { if (!stop) setLive((v) => v ?? []); });
    scan();
    const iv = setInterval(scan, 4000);
    return () => { stop = true; clearInterval(iv); };
  }, [sandboxId, active, running]);

  useEffect(() => { if (running || transition) { setStarting(false); setStartErr(false); } }, [running, transition]);
  // watchdog: if the start call succeeded but state never leaves 'stopped' (capacity
  // wait, lost poll), un-stick the button so the user can retry instead of staring at
  // an eternal "Starting…"
  useEffect(() => {
    if (!starting) return;
    const t = setTimeout(() => { setStarting(false); setStartErr(true); }, 25000);
    return () => clearTimeout(t);
  }, [starting]);
  const doStart = () => {
    setStartErr(false); setStarting(true);
    onStart().catch(() => { setStarting(false); setStartErr(true); });
  };

  const ports = Array.from(new Set([...(live || []), ...exposedPorts])).sort((a, b) => a - b);
  const submit = () => { const p = parseInt(port, 10); if (p >= 1 && p <= 65535) onBrowser(p); };
  const busy = transition || starting;
  // Nothing to start from this state (lost, a never-ran failed-start): no button that can only 409.
  const blocked = !busy && !canStart;
  const gb = fmtGb(spec?.ramMb);

  return (
    <div className="relative h-full w-full overflow-hidden bg-[var(--tb-bg,#0a0a0c)]">
      <DitherClouds />
      <CloudScrim />
      <div className="absolute inset-0 overflow-y-auto">
        <div className="relative mx-auto flex min-h-full w-full max-w-2xl flex-col gap-5 px-5 pb-6">

          <div className="nt-rise pt-10 sm:pt-12">
            <div className="mb-3 text-[10px] uppercase tracking-[0.3em] text-[var(--tb-dim,#a1a1aa)]">Platinum Tabs</div>
            <h1 className="text-[clamp(36px,6vw,56px)] font-bold leading-none tracking-[-0.03em] text-[var(--tb-fg,#e4e4e7)]">New tab</h1>
          </div>

          {/* the machine — identity + specs on one quiet line */}
          <div className={'nt-rise flex items-center gap-2 px-3.5 py-2.5 ' + PANEL} style={{ animationDelay: '40ms' }}>
            <span className={stateDot(state)} />
            <span className="truncate text-[12px] text-[var(--tb-fg,#e4e4e7)]">{name || sandboxId}</span>
            {region && <span className="shrink-0 text-[11px] text-[var(--tb-mut,#6b6b72)]">{region}</span>}
            {!running && state && <span className="shrink-0 text-[11px] text-[var(--tb-mut,#6b6b72)]">· {state}</span>}
            <div className="flex-1" />
            {(spec?.cpu != null || gb != null || spec?.diskGb != null) && (
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--tb-mut,#6b6b72)]">
                {[spec?.cpu != null ? `${spec.cpu} vCPU` : null, gb != null ? `${gb} GB` : null, spec?.diskGb != null ? `${spec.diskGb} GB disk` : null]
                  .filter(Boolean).join(' · ')}
              </span>
            )}
          </div>

          <div className="nt-rise flex flex-col gap-2" style={{ animationDelay: '80ms' }}>
            {!running && (
              <button autoFocus disabled={busy || blocked} onClick={doStart}
                className={CARD + (busy || blocked ? ' opacity-70' : '')}>
                <span className={'w-9 shrink-0 whitespace-nowrap text-center text-[17px] text-[var(--tb-dim,#a1a1aa)]' + (busy ? ' animate-pulse' : '')}>▶</span>
                <span className="min-w-0">
                  <span className="block text-[13px] text-[var(--tb-fg,#e4e4e7)]">
                    {busy ? (state === 'resuming' || state === 'restoring' ? 'Resuming…' : 'Starting…') : blocked ? `Can’t start while ${state || 'unknown'}` : startErr ? 'Start failed — retry' : state === 'failed-start' ? 'Retry start' : 'Start sandbox'}
                  </span>
                  <span className="block truncate text-[11px] text-[var(--tb-mut,#6b6b72)]">
                    {blocked ? 'this sandbox has nothing to start from; see the dashboard' : startErr ? 'the start call didn’t go through — tap to try again' : 'terminals and previews need the sandbox up'}
                  </span>
                </span>
                {!busy && !blocked && <kbd className={KBD}>↵</kbd>}
              </button>
            )}
            <button autoFocus={running} onClick={onTerminal} className={CARD + (!running ? ' opacity-80' : '')}>
              <span className="w-9 shrink-0 whitespace-nowrap text-center text-[17px] text-[var(--tb-dim,#a1a1aa)]">▸_</span>
              <span className="min-w-0">
                <span className="block text-[13px] text-[var(--tb-fg,#e4e4e7)]">Terminal</span>
                <span className="block truncate text-[11px] text-[var(--tb-mut,#6b6b72)]">persistent shell — survives reload</span>
              </span>
              {running && <kbd className={KBD}>↵</kbd>}
            </button>
          </div>

          {detached.length > 0 && (
            <div className={'nt-rise ' + PANEL} style={{ animationDelay: '120ms' }}>
              <div className={HEAD}>Reattach — still running</div>
              <div className="flex flex-col divide-y divide-[var(--tb-border,#212126)]">
                {detached.map((s) => (
                  <div key={s} className="flex items-center">
                    <button className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2.5 text-left hover:bg-[var(--tb-hover,#ffffff14)]" onClick={() => onReattach(s)}>
                      <span className="shrink-0 text-[var(--tb-mut,#6b6b72)]">↺</span>
                      <span className="truncate text-[12px] text-[var(--tb-fg,#e4e4e7)]">{titles[s]?.title || 'shell'}</span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--tb-mut,#6b6b72)]">{s}</span>
                    </button>
                    {/* killing a detached session is irreversible — arm on first tap when
                        something is running in it, 44px-min target either way */}
                    <button
                      className={'mr-1 flex h-10 shrink-0 items-center justify-center px-3 text-[12px] ' + (armKill === s ? 'text-red-400' : 'text-[var(--tb-mut,#6b6b72)] hover:text-red-400')}
                      title="kill session"
                      onClick={() => {
                        if (titles[s]?.busy && armKill !== s) { setArmKill(s); setTimeout(() => setArmKill((v) => (v === s ? null : v)), 2000); return; }
                        setArmKill(null); onKill(s);
                      }}>
                      {armKill === s ? 'kill?' : '✕'}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {running && (
            <div className={'nt-rise ' + PANEL} style={{ animationDelay: '160ms' }}>
              <div className={HEAD}>Preview a port</div>
              <div className="flex flex-wrap items-center gap-1.5 p-3">
                {ports.map((p) => (
                  <button key={p} className={CHIP} onClick={() => onBrowser(p)}>
                    {live?.includes(p) && <span className="h-[5px] w-[5px] rounded-full bg-emerald-400" title="listening now" />}
                    <span>:{p}</span>
                  </button>
                ))}
                {live === null && ports.length === 0 && [0, 1, 2].map((i) => (
                  <span key={i} className="h-[30px] w-14 animate-pulse border border-[var(--tb-border,#212126)] bg-[var(--tb-hover,#ffffff14)]" style={{ animationDelay: `${i * 150}ms` }} />
                ))}
                <span className="flex items-stretch">
                  <input
                    className="w-24 border border-dashed border-[var(--tb-border,#212126)] bg-transparent px-2.5 py-1.5 font-mono text-[12px] text-[var(--tb-fg,#e4e4e7)] placeholder:text-[var(--tb-mut,#6b6b72)] focus:border-solid focus:border-[var(--tb-dim,#a1a1aa)] focus:outline-none"
                    inputMode="numeric" enterKeyHint="go" placeholder=":port" title="open any port — Enter" value={port}
                    onChange={(e) => setPort(e.target.value.replace(/[^0-9]/g, ''))}
                    onKeyDown={(e) => { if (e.key === 'Enter') submit(); }} />
                  {/* the iOS numeric pad has no return key — give the value a button */}
                  {port && (
                    <button className="border border-l-0 border-[var(--tb-border,#212126)] bg-[var(--tb-bg,#0a0a0c)] px-2.5 font-mono text-[12px] text-[var(--tb-fg,#e4e4e7)]" onClick={submit}>→</button>
                  )}
                </span>
                {live !== null && ports.length === 0 && (
                  <span className="text-[11px] text-[var(--tb-mut,#6b6b72)]">no listening ports yet — start a server and its chip appears here</span>
                )}
              </div>
            </div>
          )}

          {running && (
            <div className="nt-rise flex min-h-[15rem] flex-1 flex-col" style={{ animationDelay: '200ms' }}>
              <FileBrowser sandboxId={sandboxId} />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
