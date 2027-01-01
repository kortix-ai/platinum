'use client';

// Per-page LLM actions: copy the page as markdown, or hand it to an assistant.
// The markdown is fetched from /md/<slug> on demand so nothing bloats the
// page payload. Built for a product whose readers are often agents themselves.
import { useState, useCallback, useEffect, useRef } from 'react';
import { CaretDown, Check, Copy, MarkdownLogo } from '@phosphor-icons/react';

function useCopy() {
  const [done, setDone] = useState(false);
  const copy = useCallback(async (mdUrl: string) => {
    try {
      const md = await fetch(mdUrl).then((r) => r.text());
      await navigator.clipboard.writeText(md);
      setDone(true);
      setTimeout(() => setDone(false), 1600);
    } catch {
      /* clipboard blocked — no-op */
    }
  }, []);
  return { done, copy };
}

export function PageActions({ mdUrl }: { mdUrl: string }) {
  const { done, copy } = useCopy();
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // the menu closes on a click outside it or on Escape, and Escape hands focus back to its button
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const prompt = `Read https://platinum.dev${mdUrl} and help me use this Platinum API.`;
  const claude = `https://claude.ai/new?q=${encodeURIComponent(prompt)}`;
  const chatgpt = `https://chatgpt.com/?q=${encodeURIComponent(prompt)}`;

  return (
    <div className="pt-actions">
      <button type="button" className="pt-action-btn" onClick={() => copy(mdUrl)} aria-live="polite">
        {done ? <Check size={14} weight="bold" aria-hidden /> : <Copy size={14} aria-hidden />}
        {done ? 'Copied' : 'Copy for LLM'}
      </button>
      <div className="pt-action-menu" ref={menuRef}>
        <button
          type="button"
          className="pt-action-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          Open in
          <CaretDown size={12} weight="bold" aria-hidden className="pt-action-caret" />
        </button>
        {open && (
          <div className="pt-action-pop" role="menu">
            {/* the marks are the landing's own files (public/landing/agents): Claude in its colour, the OpenAI mark (simple-icons, CC0)
                drawn in the text colour through a mask so it reads in both themes */}
            <a href={claude} target="_blank" rel="noreferrer" role="menuitem" onClick={() => setOpen(false)}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/landing/agents/claude.svg" alt="" width={16} height={16} className="pt-action-mark" />
              Claude
            </a>
            <a href={chatgpt} target="_blank" rel="noreferrer" role="menuitem" onClick={() => setOpen(false)}>
              <span className="pt-action-mark pt-action-mark-openai" aria-hidden />
              ChatGPT
            </a>
            <a href={mdUrl} target="_blank" rel="noreferrer" role="menuitem" onClick={() => setOpen(false)}>
              <MarkdownLogo size={16} className="pt-action-mark" aria-hidden />
              View as Markdown
            </a>
          </div>
        )}
      </div>
    </div>
  );
}
