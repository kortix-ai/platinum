'use client';

// Mobile-only key bar above the soft keyboard for the active terminal tab. The phone
// keyboard has no Esc/Ctrl/arrows/Tab — and no easy paste/image — so we supply them.
// Drives the active terminal through the handle registry (keyed by tmux session).

import React, { useRef, useState } from 'react';
import { getTerm } from './lib';

const CTRL_LETTERS = ['a', 'c', 'd', 'e', 'k', 'l', 'r', 'u', 'w', 'z'];
const ctrl = (ch: string) => String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);

export function MobileKeybar({ activeSession }: { activeSession: string | null }) {
  const [ctrlOpen, setCtrlOpen] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const t = () => (activeSession ? getTerm(activeSession) : undefined);
  const send = (s: string) => { t()?.send(s); t()?.focus(); };

  const paste = async () => {
    try { const txt = await navigator.clipboard.readText(); if (txt) send(txt); }
    catch { /* clipboard denied — user can long-press paste into the field instead */ }
  };
  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0]; e.target.value = '';
    if (f && f.type.startsWith('image/')) await t()?.pasteImage(f);
  };

  const Btn = ({ label, onTap, wide }: { label: string; onTap: () => void; wide?: boolean }) => (
    <button
      onMouseDown={(e) => e.preventDefault()}
      onClick={onTap}
      className={'shrink-0 border border-zinc-800 bg-zinc-950 px-2.5 h-8 text-[12px] text-zinc-300 active:bg-zinc-800 ' + (wide ? 'min-w-[44px]' : '')}
    >{label}</button>
  );

  return (
    <div className="relative border-t border-zinc-900 bg-black/80">
      {ctrlOpen && (
        <div className="tabs-scroll flex gap-1 border-b border-zinc-900 px-1.5 py-1.5">
          {CTRL_LETTERS.map((l) => (
            <Btn key={l} label={'⌃' + l.toUpperCase()} onTap={() => { send(ctrl(l)); setCtrlOpen(false); }} />
          ))}
        </div>
      )}
      <div className="tabs-scroll flex items-center gap-1 px-1.5 py-1.5">
        <Btn label="esc" onTap={() => send('\x1b')} />
        <Btn label="⌃" onTap={() => setCtrlOpen((v) => !v)} />
        <Btn label="⌃C" onTap={() => send('\x03')} />
        <Btn label="tab" onTap={() => send('\t')} />
        <Btn label="←" onTap={() => send('\x1b[D')} wide />
        <Btn label="↓" onTap={() => send('\x1b[B')} wide />
        <Btn label="↑" onTap={() => send('\x1b[A')} wide />
        <Btn label="→" onTap={() => send('\x1b[C')} wide />
        <Btn label="|" onTap={() => send('|')} />
        <Btn label="/" onTap={() => send('/')} />
        <Btn label="~" onTap={() => send('~')} />
        <div className="flex-1" />
        <Btn label="paste" onTap={paste} />
        <Btn label="＋img" onTap={() => fileRef.current?.click()} />
      </div>
      <input ref={fileRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={onFile} />
    </div>
  );
}
