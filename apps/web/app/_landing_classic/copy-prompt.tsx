'use client';

// The hero's one action: copy a prompt the visitor pastes into their coding agent. The agent reads the docs index
// and the Platinum skill itself, so the page shows no install commands.

import { useEffect, useState } from 'react';
import { SITE_ORIGIN } from '@/lib/site';

export const AGENT_PROMPT = [
  'Set up Platinum in this project. Do every step yourself; the only thing I do is approve the sign-in in my browser.',
  'Platinum is the AI agent cloud: sandboxes, volumes and an AI Gateway, hosted or on your own machines.',
  `1. Read ${SITE_ORIGIN}/llms.txt and the skill at ${SITE_ORIGIN}/.well-known/agent-skills/platinum/SKILL.md.`,
  '2. Install the CLI (npm install -g @platinum-dev/cli) and run `pt login`. It opens my browser once, where I sign up or sign in and approve.',
  '3. Mint a key for this project with `pt key create --name <project>` and write it straight into the gitignored .env as PT_TOKEN, with PT_API_URL=https://api.platinum.dev. Never print a key to the chat or ask me to paste one.',
  '4. Install the SDK that fits this codebase (@platinum-dev/sdk or platinum-sdk) and wire it in, reading PT_API_URL and PT_TOKEN from the environment. Add both names, without values, to .env.example.',
  '5. Prove it works: create an ephemeral sandbox, run a command in it, show me the output, then delete it.',
  `If I'd rather self-host, follow ${SITE_ORIGIN}/docs/self-hosting instead and point PT_API_URL at my control plane.`,
].join('\n');

// One copied state for every button on the page, so the C key flips them all.
const subs = new Set<(v: boolean) => void>();
let resetTimer: ReturnType<typeof setTimeout> | null = null;
function copyPrompt() {
  navigator.clipboard?.writeText(AGENT_PROMPT).then(() => {
    subs.forEach((f) => f(true));
    if (resetTimer) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => subs.forEach((f) => f(false)), 1600);
  });
}

/** `hotkey`: this instance also listens for the C key (one per page). `hint`: show the line beside the button. */
export default function CopyPrompt({ hotkey = false, hint = true }: { hotkey?: boolean; hint?: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    subs.add(setCopied);
    return () => { subs.delete(setCopied); };
  }, []);
  useEffect(() => {
    if (!hotkey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'c' && e.key !== 'C') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (window.getSelection()?.toString()) return;
      copyPrompt();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hotkey]);
  const copy = copyPrompt;

  return (
    <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
      <button type="button" onClick={copy} className="pt-btn-primary" aria-live="polite" aria-keyshortcuts={hotkey ? 'C' : undefined}>
        {copied ? '✓ Copied' : 'Copy prompt'}
        {hotkey && <kbd className="pt-kbd" aria-hidden>C</kbd>}
      </button>
      {hint && <span className="text-[13px]" style={{ color: 'var(--pt-500)' }}>
        Paste it into Claude Code, Codex or any coding agent.
      </span>}
    </div>
  );
}
