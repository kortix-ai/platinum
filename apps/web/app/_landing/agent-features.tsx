// "A computer per agent": five cells of the landing grid, each a title, one line with its key words bright, and a
// small product UI that shows the mechanism. Every fact is in the docs (docs/sandboxes.md, docs/billing.md) or the
// published p50; names and ids in the UIs are made up. Static server markup; the only motion is CSS loops:
// the boot bar fills in exactly 0.6 s, and a few hosts in the scale grid change state. Reduced motion shows the end state.

import type { CSSProperties, ReactNode } from 'react';

function Cell({ title, children, ui, wide }: { title: string; children: ReactNode; ui: ReactNode; wide?: boolean }) {
  return (
    <article className={`pl-cell pl-af${wide ? ' pl-af-wide' : ''}`}>
      <div className="pl-af-ui" aria-hidden>{ui}</div>
      <h3 className="pl-h3">{title}</h3>
      <p className="pl-body">{children}</p>
    </article>
  );
}

const VMS = ['agent-a', 'agent-b', 'agent-c'];

/** One host, three microVMs: each its own kernel, disk and network. */
function IsolateUi() {
  return (
    <div className="pl-iso">
      <span className="pl-iso-host">host</span>
      {VMS.map((vm) => (
        <div key={vm} className="pl-iso-vm">
          <span className="pl-iso-name">{vm}</span>
          {['kernel', 'disk', 'network'].map((k) => (
            <span key={k} className="pl-iso-row"><i />{k}</span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Create call to running, on a 0.6 s scale; the fill runs for exactly 0.6 s. */
function BootUi() {
  return (
    <div className="pl-boot">
      <div className="pl-boot-ends"><span>create</span><span className="pl-boot-on">running</span></div>
      <div className="pl-boot-track"><span className="pl-boot-fill" /></div>
      <div className="pl-boot-ticks tabular-nums"><span>0</span><span>0.2</span><span>0.4</span><span>0.6 s</span></div>
    </div>
  );
}

/** Stop keeps memory and processes; only the disk bills while stopped. */
function PauseUi() {
  const rows: [string, string, boolean?][] = [
    ['running', 'compute and disk', true],
    ['stopped', 'memory saved, disk only'],
    ['running', 'processes resume', true],
  ];
  return (
    <ol className="pl-steps">
      {rows.map(([s, note, on], i) => (
        <li key={i} data-on={on || undefined}><span className="pl-steps-s">{s}</span><span className="pl-steps-n">{note}</span></li>
      ))}
    </ol>
  );
}

/** One snapshot, three forks. */
function ForkUi() {
  return (
    <div className="pl-fork">
      <div className="pl-fork-root"><span>agent-7</span><span className="pl-fork-tag">snapshot</span></div>
      {[1, 2, 3].map((n) => (
        <div key={n} className="pl-fork-row"><span>fork {n}</span><span className="pl-fork-on">running</span></div>
      ))}
    </div>
  );
}

/** Hosts filling with sandboxes: a few cells change state on a slow loop. */
function ScaleUi() {
  return (
    <div className="pl-scale">
      {Array.from({ length: 96 }, (_, i) => {
        const on = (i * 37) % 11 > 3;
        const blink = (i * 53) % 7 === 0;
        return <i key={i} data-on={on || undefined} data-blink={blink || undefined} style={blink ? ({ '--b': `${(i % 7) * 0.6}s` } as CSSProperties) : undefined} />;
      })}
    </div>
  );
}

export default function AgentFeatures() {
  return (
    <div className="pl-afs">
      <Cell wide title="A microVM per sandbox" ui={<IsolateUi />}>
        Every sandbox has <b>its own kernel, disk and network</b>. Untrusted, AI-written code stays inside it.
      </Cell>
      <Cell title="Running in under a second" ui={<BootUi />}>
        From the create call to <b>running code</b>, the p50 in production.
      </Cell>
      <Cell title="Stop and resume" ui={<PauseUi />}>
        Stop saves <b>memory and every process</b>. A stopped sandbox bills only its disk.
      </Cell>
      <Cell title="Snapshot and fork" ui={<ForkUi />}>
        Snapshot a running sandbox and <b>fork it into copies</b> that boot from the same disk.
      </Cell>
      <Cell title="Thousands at once" ui={<ScaleUi />}>
        Run <b>thousands of concurrent sandboxes</b>. Placement knows the capacity of every host.
      </Cell>
    </div>
  );
}
