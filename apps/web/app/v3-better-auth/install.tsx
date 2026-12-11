'use client';

// The README's install box: the agent prompt first, then the CLI, TypeScript and Python. Commands are verbatim from
// docs/cli.md and docs/quickstart.md.

import { useState } from 'react';
import { AGENT_PROMPT } from '../_landing_classic/copy-prompt';

const TABS = [
  { k: 'Prompt', code: AGENT_PROMPT },
  { k: 'CLI', code: 'npm install -g @platinum-dev/cli\npt login\npt sandbox create -t pt-base' },
  { k: 'TypeScript', code: 'npm install @platinum-dev/sdk' },
  { k: 'Python', code: 'pip install platinum-sdk' },
];

export default function Install() {
  const [tab, setTab] = useState(0);
  const [copied, setCopied] = useState(false);
  const copy = () => navigator.clipboard?.writeText(TABS[tab].code).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1400); });
  return (
    <div className="v3-install">
      <div className="v3-install-tabs" role="tablist">
        {TABS.map((t, i) => (
          <button key={t.k} type="button" role="tab" aria-selected={i === tab} className={i === tab ? 'is-on' : undefined} onClick={() => setTab(i)}>{t.k}</button>
        ))}
      </div>
      <div className="v3-install-body">
        <pre><code>{TABS[tab].code.split('\n').map((l, i) => <span key={i}>{tab > 0 && <b>$ </b>}{l}{'\n'}</span>)}</code></pre>
        <button type="button" className="v3-install-copy" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
      </div>
    </div>
  );
}
