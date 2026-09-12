'use client';

// Mobile-only key bar above the soft keyboard for the active terminal tab. The phone
// keyboard has no Esc/Ctrl/arrows/Tab — and no easy paste/image — so we supply them.
// Drives the active terminal through the handle registry (keyed by tmux session).

import React, { useRef, useState } from 'react';
import { getTerm } from './lib';

const CTRL_LETTERS = ['a', 'c', 'd', 'e', 'k', 'l', 'r', 'u', 'v', 'w', 'z'];
const ctrl = (ch: string) => String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);

// EVERY key must be on screen. This bar used to be one scrollbarless row: on a 390px
// phone ~160px of it was visible, so most keys lived past an invisible fold and a
// horizontal drag on a strip that thin is not a discoverable gesture. Now the keys
// auto-fit into as many equal columns as the width allows and WRAP — one row in
// landscape, two on a phone, nothing hidden, no scrolling anywhere.
const KEY_GRID = 'grid grid-cols-[repeat(auto-fit,minmax(40px,1fr))] gap-1 px-1.5 py-1.5';

// Declared outside render (a component defined in render resets its state each tick).
function KBtn({ label, onTap, muted, wide }: { label: string; onTap: () => void; muted?: boolean; wide?: boolean }) {
  return (
    <button
      onMouseDown={(e) => e.preventDefault()}
      onClick={onTap}
      className={'flex h-8 min-w-0 items-center justify-center border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-1 text-[12px] active:bg-[var(--tb-hover,#ffffff22)] '
        + (wide ? 'col-span-2 ' : '') + (muted ? 'text-[var(--tb-dim,#a1a1aa)]' : 'text-[var(--tb-fg,#e4e4e7)]')}
    >{label}</button>
  );
}

export function MobileKeybar({ activeSession }: { activeSession: string | null }) {
  const [ctrlOpen, setCtrlOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const t = () => (activeSession ? getTerm(activeSession) : undefined);
  const send = (s: string) => { t()?.send(s); t()?.focus(); };

  const paste = async () => {
    // MUST go through the terminal's paste (bracketed-paste aware) — raw send() would
    // let the first newline of a multi-line clipboard submit Claude's prompt early.
    try { const txt = await navigator.clipboard.readText(); if (txt) { t()?.paste(txt); t()?.focus(); } } catch { /* denied */ }
  };
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; e.target.value = '';
    if (f && f.type.startsWith('image/')) await t()?.pasteImage(f);
  };

  return (
    <div className="relative shrink-0 border-t border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)]">
      {ctrlOpen && (
        <div className={KEY_GRID + ' border-b border-[var(--tb-border,#212126)]'}>
          {CTRL_LETTERS.map((l) => <KBtn key={l} label={'⌃' + l.toUpperCase()} onTap={() => { send(ctrl(l)); setCtrlOpen(false); }} />)}
        </div>
      )}
      <div className={KEY_GRID}>
        <KBtn label="esc" onTap={() => send('\x1b')} />
        <KBtn label="⌃" onTap={() => setCtrlOpen((v) => !v)} />
        <KBtn label="⌃C" onTap={() => send('\x03')} />
        <KBtn label="tab" onTap={() => send('\t')} />
        <KBtn label="←" onTap={() => send('\x1b[D')} />
        <KBtn label="↓" onTap={() => send('\x1b[B')} />
        <KBtn label="↑" onTap={() => send('\x1b[A')} />
        <KBtn label="→" onTap={() => send('\x1b[C')} />
        <KBtn label="|" onTap={() => send('|')} muted />
        <KBtn label="/" onTap={() => send('/')} muted />
        <KBtn label="~" onTap={() => send('~')} muted />
        {/* selectable-text scrollback — THE mobile way to select part of the screen */}
        <KBtn label="sel" onTap={() => { t()?.openText(); }} muted />
        <KBtn label="copy" onTap={() => { t()?.copy(); }} muted />
        <KBtn label="paste" onTap={paste} muted />
        {/* double-wide: the longest label, and 15 keys + this one = 16 units fills the
            8-column row a 360-402px phone lays out — no orphan cell at the end */}
        <KBtn label="＋img" onTap={() => fileRef.current?.click()} muted wide />
      </div>
      {/* no `capture` — it forces the CAMERA and makes existing screenshots unreachable;
          bare accept=image/* offers Photo Library / Take Photo / Choose File */}
      <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
    </div>
  );
}
