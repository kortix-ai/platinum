'use client';

// Terminal: a box's terminals, inline. Each tab is a tmux session `tab-<id>` on
// the box user's tmux server — the same sessions `ptxp attach --tab <id>` opens,
// so a tab started in your local terminal shows up here and the other way round.
// The terminal itself is the Tabs workspace's TerminalTab (run as `dev`). The full
// workspace (browser tabs, layout sync) is one link away at /tabs?id=…

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { exec, tmuxAs } from '@/components/tabs/lib';
import { TerminalTab } from '@/components/tabs/terminal-tab';
import { MobileKeybar } from '@/components/tabs/mobile-keybar';
import { THEME_VARS } from '@/components/tabs/prefs';
import { toast } from '@/lib/toast';
import { type Box, BOX_USER, errText, startBox, stateTone } from './lib';
import { Glyph, cx } from './ui';
import { Button } from '@/components/ui/button';
import { EmptyBoxes } from './boxes';

const uid = () => Math.random().toString(36).slice(2, 7) + Date.now().toString(36).slice(-3);
const TAB_RE = /^tab-[A-Za-z0-9_-]{1,64}$/;
const TMUX = tmuxAs(BOX_USER);
// The box's own record of which tabs this browser had open, so a reload lands on
// the same strip; live sessions found on the box are unioned in on every poll.
const memKey = (id: string) => `pt.x.tabs:${id}`;
const readMem = (id: string): string[] => { try { const v = JSON.parse(localStorage.getItem(memKey(id)) || '[]'); return Array.isArray(v) ? v.filter((s) => TAB_RE.test(s)) : []; } catch { return []; } };
const writeMem = (id: string, s: string[]) => { try { localStorage.setItem(memKey(id), JSON.stringify(s)); } catch {} };

async function liveTabs(sandboxId: string): Promise<{ name: string; cmd: string }[] | null> {
  try {
    const { ok, stdout } = await exec(sandboxId, `${TMUX} list-panes -a -F '#{session_name}|#{pane_current_command}' 2>/dev/null || true`);
    if (!ok) return null;
    const seen = new Map<string, string>();
    for (const line of stdout.split('\n')) {
      const [name, cmd] = line.trim().split('|');
      if (name && TAB_RE.test(name) && !seen.has(name)) seen.set(name, (cmd || '').replace(/^-/, ''));
    }
    return [...seen].map(([name, cmd]) => ({ name, cmd }));
  } catch { return null; }
}

function useIsPhone() {
  const [p, setP] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px), (hover: none)');
    const f = () => setP(mq.matches); f();
    mq.addEventListener('change', f); return () => mq.removeEventListener('change', f);
  }, []);
  return p;
}

export function TerminalSection({ boxes, boxId, onPick, onChanged }: {
  boxes: Box[]; boxId: string | null; onPick: (id: string) => void; onChanged: () => void;
}) {
  const box = boxes.find((b) => b.id === boxId) || boxes[0] || null;
  if (!box) return <EmptyBoxes />;
  return (
    <div>
      {boxes.length > 1 && (
        <div className="mb-3 flex gap-1 overflow-x-auto" style={{ scrollbarWidth: 'none' }} role="tablist" aria-label="Box">
          {boxes.map((b) => (
            <button key={b.id} role="tab" aria-selected={b.id === box.id} onClick={() => onPick(b.id)}
              className={cx('flex shrink-0 items-center gap-2 border px-3 py-1.5 text-[12px]',
                b.id === box.id ? 'border-[var(--x-dim)] text-[var(--x-fg)]' : 'border-[var(--x-line)] text-[var(--x-mut)] hover:text-[var(--x-fg)]')}>
              <span className={cx('h-1.5 w-1.5', stateTone(b.state))} />{b.name}
            </button>
          ))}
        </div>
      )}
      {/* key: a box switch remounts the strip; the sessions live on in tmux */}
      <BoxTerminals key={box.id} box={box} onChanged={onChanged} />
    </div>
  );
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'su', 'login', '']);

function BoxTerminals({ box, onChanged }: { box: Box; onChanged: () => void }) {
  const phone = useIsPhone();
  const running = box.state === 'running';
  const [tabs, setTabs] = useState<string[]>(() => readMem(box.id));
  const [active, setActive] = useState<string | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const killed = useRef(new Set<string>());

  useEffect(() => { writeMem(box.id, tabs); }, [box.id, tabs]);
  useEffect(() => { if (!active || !tabs.includes(active)) setActive(tabs[0] ?? null); }, [tabs, active]);

  // Union in the sessions living on the box (opened by the CLI, another browser, or
  // an earlier visit). Paused while the page is hidden: a poll is an exec, and execs
  // count as activity that would keep an idle box from auto-stopping.
  const sync = useCallback(async () => {
    const live = await liveTabs(box.id);
    if (!live) return;
    setLabels(Object.fromEntries(live.map((l) => [l.name, SHELLS.has(l.cmd) ? '' : l.cmd])));
    const names = live.map((l) => l.name).filter((n) => !killed.current.has(n));
    setTabs((ts) => {
      const add = names.filter((n) => !ts.includes(n));
      const next = add.length ? [...ts, ...add] : ts;
      return next.length ? next : ['tab-' + uid()];
    });
  }, [box.id]);
  useEffect(() => {
    if (!running) return;
    let iv: ReturnType<typeof setInterval> | null = null;
    const start = () => { if (!iv) { sync(); iv = setInterval(sync, 6000); } };
    const stop = () => { if (iv) { clearInterval(iv); iv = null; } };
    const vis = () => (document.hidden ? stop() : start());
    document.addEventListener('visibilitychange', vis);
    if (!document.hidden) start();
    return () => { stop(); document.removeEventListener('visibilitychange', vis); };
  }, [running, sync]);
  // a box that was never opened here starts with one tab
  useEffect(() => { if (!tabsRef.current.length) setTabs(['tab-' + uid()]); }, []);

  const add = () => { const s = 'tab-' + uid(); setTabs((ts) => [...ts, s]); setActive(s); };
  const close = (s: string) => {
    killed.current.add(s);
    setTabs((ts) => ts.filter((x) => x !== s));
    // kill AFTER the terminal unmounts, or its reconnect resurrects the session
    setTimeout(() => { exec(box.id, `${TMUX} kill-session -t ${s} 2>/dev/null || true`).catch(() => {}); }, 300);
  };
  const drop = (s: string) => setTabs((ts) => ts.filter((x) => x !== s)); // ended elsewhere
  const start = () => { startBox(box).then(onChanged).catch((e) => toast.error(errText(e))); };

  return (
    <div className="flex flex-col border border-[var(--x-line)] bg-[var(--x-panel)]"
      style={{ ...(THEME_VARS.platinum as React.CSSProperties), height: phone ? 'calc(100dvh - 210px)' : 'min(72dvh, 760px)', minHeight: 320 }}>
      <div className="flex h-9 shrink-0 items-stretch border-b border-[var(--x-line)]">
        <div className="flex min-w-0 flex-1 items-stretch overflow-x-auto" style={{ scrollbarWidth: 'none' }} role="tablist" aria-label="Terminals">
          {tabs.map((s, i) => (
            <div key={s} role="tab" aria-selected={s === active} onClick={() => setActive(s)}
              className={cx('group flex shrink-0 cursor-pointer items-center gap-1.5 border-r border-[var(--x-line)] pl-3 pr-1 text-[11px]',
                s === active ? 'bg-[var(--x-raise)] text-[var(--x-fg)]' : 'text-[var(--x-mut)] hover:text-[var(--x-fg)]')}
              style={s === active ? { boxShadow: 'inset 0 -1px 0 currentColor' } : undefined} title={s}>
              <span className="text-[var(--x-mut)]">▸_</span>
              <span className="max-w-[10rem] truncate">{labels[s] || `${i + 1}`}</span>
              <Button variant="ghost" size="sm" icon aria-label="Close (ends the session)" className="tab-x" title="Close (ends the session)" onClick={(e) => { e.stopPropagation(); close(s); }}>✕</Button>
            </div>
          ))}
          <button onClick={add} title="New terminal" className="flex shrink-0 items-center border-r border-[var(--x-line)] px-3 text-[var(--x-mut)] hover:text-[var(--x-fg)]">{Glyph.plus(13)}</button>
        </div>
        <a href={`/tabs?id=${encodeURIComponent(box.id)}`} target="_blank" rel="noopener"
          className="flex shrink-0 items-center gap-1.5 border-l border-[var(--x-line)] px-3 text-[10px] uppercase tracking-[0.18em] text-[var(--x-mut)] hover:text-[var(--x-fg)]" title="Open the full Tabs workspace">
          <span className="hidden sm:inline">workspace</span>{Glyph.external(12)}
        </a>
      </div>
      <div className="relative min-h-0 flex-1">
        {tabs.map((s) => (
          <div key={s} className="absolute inset-0" style={{ display: s === active ? 'block' : 'none' }}>
            <TerminalTab sandboxId={box.id} session={s} user={BOX_USER} active={s === active} running={running} onStart={start} onSessionGone={drop} />
          </div>
        ))}
      </div>
      {phone && active && <MobileKeybar activeSession={active} />}
    </div>
  );
}
