'use client';

// Mobile-only key bar above the soft keyboard for the active terminal tab. The phone
// keyboard has no Esc/Ctrl/arrows/Tab — and no easy paste/image — so we supply them.
// Drives the active terminal through the handle registry (keyed by tmux session).

import React, { useRef, useState } from 'react';
import { getTerm } from './lib';

const CTRL_LETTERS = ['a', 'c', 'd', 'e', 'k', 'l', 'r', 'u', 'v', 'w', 'z'];
const ctrl = (ch: string) => String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);

// Declared outside render (a component defined in render resets its state each tick).
function KBtn({ label, onTap, wide }: { label: string; onTap: () => void; wide?: boolean }) {
  return (
    <button
      onMouseDown={(e) => e.preventDefault()}
      onClick={onTap}
      className={'flex h-8 shrink-0 items-center justify-center border border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)] px-2.5 text-[12px] text-[var(--tb-fg,#e4e4e7)] active:bg-[var(--tb-hover,#ffffff22)] ' + (wide ? 'min-w-[44px]' : '')}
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
    <div className="relative border-t border-[var(--tb-border,#212126)] bg-[var(--tb-panel,#101013)]">
      {ctrlOpen && (
        <div className="tabs-scroll flex gap-1 border-b border-[var(--tb-border,#212126)] px-1.5 py-1.5">
          {CTRL_LETTERS.map((l) => <KBtn key={l} label={'⌃' + l.toUpperCase()} onTap={() => { send(ctrl(l)); setCtrlOpen(false); }} />)}
        </div>
      )}
      {/* keys scroll; copy/paste/＋img are PINNED right — on a 390px phone they used to
          live past the fold of a scrollbarless row, i.e. the two most important mobile
          affordances (paste a prompt, attach a screenshot) were effectively invisible. */}
      <div className="flex items-center">
        <div className="tabs-scroll flex min-w-0 flex-1 items-center gap-1 px-1.5 py-1.5">
          <KBtn label="esc" onTap={() => send('\x1b')} />
          <KBtn label="⌃" onTap={() => setCtrlOpen((v) => !v)} />
          <KBtn label="⌃C" onTap={() => send('\x03')} />
          <KBtn label="tab" onTap={() => send('\t')} />
          <KBtn label="←" onTap={() => send('\x1b[D')} wide />
          <KBtn label="↓" onTap={() => send('\x1b[B')} wide />
          <KBtn label="↑" onTap={() => send('\x1b[A')} wide />
          <KBtn label="→" onTap={() => send('\x1b[C')} wide />
          <KBtn label="|" onTap={() => send('|')} />
          <KBtn label="/" onTap={() => send('/')} />
          <KBtn label="~" onTap={() => send('~')} />
        </div>
        <div className="flex shrink-0 items-center gap-1 border-l border-[var(--tb-border,#212126)] px-1.5 py-1.5">
          {/* selectable-text scrollback — THE mobile way to select part of the screen */}
          <KBtn label="sel" onTap={() => { t()?.openText(); }} />
          <KBtn label="copy" onTap={() => { t()?.copy(); }} />
          <KBtn label="paste" onTap={paste} />
          <KBtn label="＋img" onTap={() => fileRef.current?.click()} />
        </div>
      </div>
      {/* no `capture` — it forces the CAMERA and makes existing screenshots unreachable;
          bare accept=image/* offers Photo Library / Take Photo / Choose File */}
      <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onFile} />
    </div>
  );
}
