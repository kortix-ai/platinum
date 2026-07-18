'use client';

// Per-page LLM actions: copy the page as markdown, or hand it to an assistant.
// The markdown is fetched from /api/md/<slug> on demand so nothing bloats the
// page payload. Built for a product whose readers are often agents themselves.
import { useState, useCallback } from 'react';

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

  const prompt = `Read https://platinum.dev${mdUrl} and help me use this Platinum API.`;
  const claude = `https://claude.ai/new?q=${encodeURIComponent(prompt)}`;
  const chatgpt = `https://chatgpt.com/?q=${encodeURIComponent(prompt)}`;

  return (
    <div className="pt-actions">
      <button type="button" className="pt-action-btn" onClick={() => copy(mdUrl)}>
        {done ? '✓ Copied' : 'Copy for LLM'}
      </button>
      <div className="pt-action-menu">
        <button
          type="button"
          className="pt-action-btn pt-action-caret"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          Open in…
        </button>
        {open && (
          <div className="pt-action-pop" role="menu" onMouseLeave={() => setOpen(false)}>
            <a href={claude} target="_blank" rel="noreferrer" role="menuitem">Claude</a>
            <a href={chatgpt} target="_blank" rel="noreferrer" role="menuitem">ChatGPT</a>
            <a href={mdUrl} target="_blank" rel="noreferrer" role="menuitem">View as Markdown</a>
          </div>
        )}
      </div>
    </div>
  );
}
