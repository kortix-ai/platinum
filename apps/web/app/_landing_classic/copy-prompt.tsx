'use client';

// The home page's main action: copy one onboarding prompt for a coding agent (the dashboard guide's prompt, every
// product named; lib/agent-guide.ts). Every button copies the same text, and the C key copies it from anywhere on
// the page except while typing. A copy from any of them flips every button to "Copied" for a moment.

import { useEffect, useState } from 'react';
import { buildAgentPrompt } from '@/lib/agent-guide';

export const LANDING_PROMPT = buildAgentPrompt({
  features: { browsersEnabled: true, volumes: true, runnersEnabled: true, namedInferenceEnabled: true },
});

const EVENT = 'pt-prompt-copied';

export async function copyPrompt() {
  try {
    await navigator.clipboard.writeText(LANDING_PROMPT);
    window.dispatchEvent(new Event(EVENT));
  } catch {
    // No clipboard (an insecure origin or a denied permission): the prompt stays readable in the Get started box.
  }
}

function useCopied() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const on = () => { setCopied(true); clearTimeout(t); t = setTimeout(() => setCopied(false), 1800); };
    window.addEventListener(EVENT, on);
    return () => { window.removeEventListener(EVENT, on); clearTimeout(t); };
  }, []);
  return copied;
}

/** A Copy prompt button with the C key hint. `quiet` is the left pane's underlined link style. */
export function CopyPromptButton({ quiet = false, id }: { quiet?: boolean; id?: string }) {
  const copied = useCopied();
  return (
    <button
      type="button"
      id={id}
      onClick={copyPrompt}
      className={quiet ? 'pt-cta-quiet mx-copy-quiet' : 'mx-btn mx-btn-primary'}
      aria-keyshortcuts="c"
      aria-live="polite"
    >
      {copied ? 'Copied' : 'Copy prompt'}
      <kbd className="mx-kbd" aria-hidden>C</kbd>
    </button>
  );
}

/** Mounted once: the C key copies the prompt unless focus is in a field or a modifier is held. */
export function CopyPromptHotkey() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'c' && e.key !== 'C') return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      void copyPrompt();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return null;
}

/** The Get started box: the whole prompt, readable, with its copy button. */
export function PromptBox() {
  return (
    <div className="mx-prompt">
      <div className="mx-prompt-head">
        <span className="mx-card-label">Prompt for your coding agent</span>
        <CopyPromptButton />
      </div>
      <pre className="pt-code mx-prompt-body">{LANDING_PROMPT}</pre>
    </div>
  );
}
