'use client';

// The one install command, in a frame, with a copy button. The text is
// server-rendered (selectable without JS); the button only writes it to the
// clipboard and says so for a moment.

import { useEffect, useRef, useState } from 'react';

// PTXP is private (lib/ptxp-access.ts): the installer, the releases and the
// migration prompt answer only a key of an org with PTXP, so the install sends
// PLATINUM_API_KEY (exported) and the agent reads the prompt from the binary.
export const INSTALL = 'curl -fsSL -H "Authorization: Bearer $PLATINUM_API_KEY" https://www.platinum.dev/ptxp/install.sh | sh && ptxp';
/** The whole onboarding, as the spec has it: one sentence to your coding agent. */
export const AGENT = 'Set me up on PTXP: run `ptxp migrate --print` and follow it';

/** `lead`: the hero's first command (the agent sentence), framed in the accent. */
export default function CopyCommand({ command = INSTALL, label = 'Install', prompt = '$', lead = false }: { command?: string; label?: string; prompt?: string; lead?: boolean }) {
  const [copied, setCopied] = useState(false);
  const id = `ptxp-cmd-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = () => {
    const done = () => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    };
    navigator.clipboard?.writeText(command).then(done, () => {
      // no clipboard permission: select the text so ⌘C works
      const sel = window.getSelection();
      const node = document.getElementById(id);
      if (sel && node) { sel.selectAllChildren(node); }
    });
  };

  return (
    <div className={lead ? 'ptxp-cmd ptxp-cmd-lead pt-frame' : 'ptxp-cmd pt-frame'}>
      <span className="ptxp-cmd-prompt" aria-hidden>{prompt}</span>
      <code id={id} className="ptxp-cmd-text">{command}</code>
      <button
        type="button"
        onClick={copy}
        data-copied={copied}
        className="pt-copy-btn ptxp-cmd-copy"
        aria-label={copied ? 'Copied' : `Copy the ${label.toLowerCase()} command`}
      >
        {copied ? '✓ copied' : 'copy'}
      </button>
      <span className="sr-only" aria-live="polite">{copied ? 'Copied to clipboard' : ''}</span>
    </div>
  );
}
