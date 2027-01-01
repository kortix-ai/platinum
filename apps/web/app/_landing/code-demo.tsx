'use client';

// The quickstart demo: the install snippet on the left and, overlapping its right edge, the sandbox that snippet
// creates, as the dashboard shows it. The window is still: it changes only when the reader picks CLI, TypeScript or
// Python. Then it shows that tab's sandbox and replays its boot once (pending → provisioning → running, 0.6 s, the
// published p50), and settles on running. Every state on screen is one the API reports (docs/sandboxes.md,
// Lifecycle); it never shows a failed start. Reduced motion skips the replay. The ids are made up.

import { useEffect, useRef, useState } from 'react';
import { CheckCircle, CircleNotch, Clock, GitFork, Pause, Camera } from '@phosphor-icons/react';
import InstallCode from './install-code';
import type { Tab } from './snippets';

type State = 'pending' | 'provisioning' | 'running';

const SBX: Record<Tab, { id: string; template: string; image: string; via: string; call: string }> = {
  cli: { id: 'sbx_7f2a', template: 'pt-base', image: 'Built-in template', via: 'pt CLI', call: 'pt sandbox create -t pt-base' },
  ts: { id: 'sbx_9c1d', template: 'py-data', image: 'python:3.13-slim', via: 'TypeScript SDK', call: 'dn.sandboxes.create({ template: "py-data" })' },
  py: { id: 'sbx_5af7', template: 'py-data', image: 'python:3.13-slim', via: 'Python SDK', call: 'dn.sandboxes.create(template="py-data")' },
};

/** The boot, in ms from the create call: when each state begins. */
const STEPS: { s: State; at: number; label: string }[] = [
  { s: 'pending', at: 0, label: 'Create accepted' },
  { s: 'provisioning', at: 100, label: 'First boot' },
  { s: 'running', at: 600, label: 'Accepting commands' },
];

const ICON = { pending: Clock, provisioning: CircleNotch, running: CheckCircle } as const;

export default function CodeDemo({ html }: { html: Record<Tab, string> }) {
  const [tab, setTab] = useState<Tab>('cli');
  const [state, setState] = useState<State>('running');
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  // a tab click is the only thing that changes the window
  const pick = (t: Tab) => {
    setTab(t);
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { setState('running'); return; }
    setState('pending');
    // played three times slower than real, so each state can be read
    for (const st of STEPS.slice(1)) timers.current.push(setTimeout(() => setState(st.s), st.at * 3));
  };

  const sbx = SBX[tab];
  const at = STEPS.findIndex((x) => x.s === state);
  const Icon = ICON[state];

  return (
    <div className="pl-demo">
      <div className="pl-demo-frame">
        <div className="pl-demo-code"><InstallCode html={html} onTab={pick} /></div>
        <div className="pl-demo-spacer" aria-hidden />
      </div>
      <aside className="pl-demo-result" aria-label="The sandbox this code creates">
        <header className="pl-win-head">
          <div>
            <div className="pl-win-name">{sbx.id}</div>
            <div className="pl-win-sub">Created by {sbx.via}</div>
          </div>
          <span className="pl-badge" data-state={state} role="status">
            <Icon size={14} weight={state === 'running' ? 'fill' : 'bold'} aria-hidden />
            {state}
          </span>
        </header>

        <div className="pl-win-call"><code>{sbx.call}</code></div>

        <dl className="pl-kv">
          <dt>Template</dt><dd>{sbx.template}</dd>
          <dt>Built from</dt><dd>{sbx.image}</dd>
          <dt>Isolation</dt><dd>microVM, own kernel</dd>
          <dt>Billing</dt><dd>{state === 'running' ? 'Per second, while running' : 'Starts when it runs'}</dd>
        </dl>

        <ol className="pl-boot-steps" aria-label="Boot">
          {STEPS.map((st, i) => (
            <li key={st.s} data-done={i <= at || undefined} data-now={i === at || undefined}>
              <span className="pl-boot-step-t">{st.s}</span>
              <span className="pl-boot-step-l">{st.label}</span>
              <span className="pl-boot-step-at tabular-nums">{(st.at / 1000).toFixed(2)} s</span>
            </li>
          ))}
        </ol>

        <div className="pl-win-actions" aria-hidden>
          <span><Pause size={14} />Stop</span>
          <span><GitFork size={14} />Fork</span>
          <span><Camera size={14} />Snapshot</span>
        </div>
      </aside>
    </div>
  );
}
