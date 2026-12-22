'use client';

// One live picture per product on the home page: real-looking product windows over one lit voxel piece that shows the
// mechanism (art/). The pictures are illustrative: names and numbers in them are examples, not claims.

import { ArrowClockwise, Check, CheckCircle, CircleNotch, DownloadSimple, FileText, FolderSimple, GearSix, House, Lock, Receipt, Tag as TagIcon, Trash, UserCircle, Users } from '@phosphor-icons/react';
import Stage, { Cursor, Tag, at } from './art/stage';
import { SPOTS } from './art/timeline';

const AGENT_MARK: Record<string, string> = { claude: 'claude', codex: 'codex', cursor: 'cursor' };
function Mark({ src }: { src: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img className="art-mark" src={`/landing/${src}.svg`} alt="" width={16} height={16} decoding="async" />;
}

/** Sandboxes: one agent's computer, running its code, forked into three identical copies. */
function SandboxesArt() {
  const lines: [string, 'cmd' | 'out' | 'ok', number][] = [
    ['git clone repo && cd repo', 'cmd', 0],
    ['pip install -r requirements.txt', 'cmd', 1],
    ['installed 42 packages', 'out', 2],
    ['python agent.py --task fix-tests', 'cmd', 3],
    ['reading 18 files…', 'out', 4],
    ['3 tests fixed, all passing', 'ok', 5],
  ];
  const S = SPOTS.sandboxes;
  const spot = [[-2, 46], [-2, 46], [-2, 44]];
  return (
    <Stage
      id="sandboxes"
      label="An agent's sandbox running code, forked into three identical sandboxes"
      tags={(step) => S.copies.map(([x, y], i) => (
        <Tag key={i} x={x + spot[i][0]} y={y + spot[i][1]} name={`sbx-agent-0${i + 2}`} note={`try approach ${'ABC'[i]}`} on={step >= 7 + i} />
      ))}
    >
      {(step) => (
        <div className="art-win art-term" style={at(28, 28, 330)}>
          <div className="art-bar"><i className="art-live" /><b>sbx-agent-01</b><span>running · own kernel</span></div>
          <div className="art-term-body art-mono">
            {lines.map(([text, kind, from]) => (
              <div key={text} className="art-line" data-kind={kind} data-in={step >= from || undefined}>
                {kind === 'ok' && <Check weight="bold" />}
                <span style={{ '--n': text.length } as React.CSSProperties}>{text}</span>
                {kind === 'cmd' && step === from && <i className="art-caret" />}
              </div>
            ))}
          </div>
          <div className="art-foot"><span>2 vCPU · 4 GiB · started in under a second</span><b className="art-chip" data-hot={step >= 6 || undefined}>fork</b></div>
        </div>
      )}
    </Stage>
  );
}

/** Volumes: one drive, mounted by three sandboxes at once, with its history and an S3 view. */
function VolumesArt() {
  const S = SPOTS.volumes;
  // newest first; a commit appears when its packet lands (steps 1, 3, 5)
  const log: [string, string, React.ReactNode, number][] = [
    ['c42', 'agent-3 wrote report.md', <FileText key="i" />, 5],
    ['c41', 'agent-1 updated data.csv', <ArrowClockwise key="i" />, 3],
    ['c40', 'agent-2 deleted tmp/', <Trash key="i" />, 1],
    ['c39', 'tag: before-cleanup', <TagIcon key="i" />, 0],
  ];
  // the order the pieces send in: agent-2, agent-1, agent-3
  const names = ['agent-2', 'agent-1', 'agent-3'];
  const spot = [[0, 36], [0, 36], [0, 34]];
  return (
    <Stage
      id="volumes"
      label="One volume mounted by three sandboxes, with a history of commits and an S3 bucket view"
      tags={() => (
        <>
          {S.agents.map(([x, y], i) => <Tag key={i} x={x + spot[i][0]} y={y + spot[i][1]} name={names[i]} note="/data" mono />)}
          <Tag x={S.bucket[0] + 74} y={S.bucket[1] - 20} name="S3 bucket" note="s3://data" mono />
        </>
      )}
    >
      {(step) => (
        <div className="art-win art-log" style={at(434, 28, 258)}>
          <div className="art-bar"><FolderSimple weight="fill" /><b>volume · data</b><span>3 mounts</span></div>
          <div className="art-log-body">
            <small>History</small>
            {log.map(([id, text, icon, from], i) => {
              const head = step >= from && !log.slice(0, i).some((l) => step >= l[3]);
              return (
                <div key={id} className="art-commit" data-in={step >= from || undefined} data-head={head || undefined}>
                  <div><i /><code>{id}</code><span>{text}</span>{icon}</div>
                </div>
              );
            })}
          </div>
          <div className="art-foot"><span>Undo anything: go back to any commit</span></div>
        </div>
      )}
    </Stage>
  );
}

const NAV: [string, React.ReactNode][] = [
  ['Overview', <House key="i" />], ['Invoices', <Receipt key="i" />], ['Customers', <Users key="i" />], ['Settings', <GearSix key="i" />],
];
const INVOICES: [string, string, string][] = [
  ['Northwind Labs', 'INV-1044', '$1,280.00'],
  ['Halden Studio', 'INV-1043', '$460.00'],
  ['Orbit Freight', 'INV-1042', '$3,915.50'],
  ['Pine & Co', 'INV-1041', '$720.00'],
];
const BARS = [38, 52, 44, 66, 58, 80, 72, 94, 84];

/** Browsers: a real browser an agent drives over CDP, signed in from a saved profile, with a live view you can take over. */
function BrowsersArt() {
  return (
    <Stage id="browsers" label="A browser an agent drives over CDP, signed in from a saved profile, with a live view you can take over">
      {(step, stage) => {
        const invoices = step >= 2;
        const human = step >= 6 && step < 9;
        const agentAt = step === 0 ? 'chart' : step < 3 ? 'nav-1' : 'act-2';
        const youAt = step < 5 || step === 9 ? 'door' : step < 7 ? 'take' : 'act-3';
        return (
          <>
            <div className="art-win art-web" style={at(24, 24, 500, 382)} data-human={human || undefined}>
              <div className="art-chrome">
                <i /><i /><i />
                <span className="art-url art-mono"><Lock weight="fill" />app.example.com/{invoices ? 'invoices' : 'dashboard'}</span>
                <UserCircle weight="fill" className="art-me" />
                {step === 2 && <em />}
              </div>
              <div className="art-page">
                <nav>
                  {NAV.map(([n, icon], i) => (
                    <span key={n} data-spot={`nav-${i}`} data-on={i === (invoices ? 1 : 0) || undefined} data-hover={(step === 1 && i === 1) || undefined}>{icon}{n}</span>
                  ))}
                </nav>
                {invoices ? (
                  <div key="inv" className="art-view">
                    <h4>Invoices</h4>
                    {INVOICES.map(([who, id, sum], i) => {
                      const saved = i === 2 && step >= 4;
                      const ok = i === 3 && step >= 8;
                      return (
                        <div key={id} className="art-row" data-on={(i === 2 && step >= 3 && step < 5) || (i === 3 && step >= 7 && step < 9) || undefined}>
                          <u>{who[0]}</u>
                          <div><b>{who}</b><small className="art-mono">{id}</small></div>
                          <span className="art-mono">{sum}</span>
                          <button type="button" tabIndex={-1} data-spot={`act-${i}`} data-done={saved || ok || undefined}>
                            {saved ? <><Check weight="bold" />Saved</> : ok ? <><Check weight="bold" />Approved</> : i === 3 ? 'Approve' : <><DownloadSimple />PDF</>}
                          </button>
                        </div>
                      );
                    })}
                    <div className="art-toast" data-in={(step >= 4 && step < 6) || undefined}><FileText weight="fill" /><b>INV-1042.pdf</b><span>downloaded</span></div>
                  </div>
                ) : (
                  <div key="home" className="art-view">
                    <h4>Overview</h4>
                    <div className="art-kpis">
                      <div><small>Paid this month</small><b className="art-mono">$48,210</b></div>
                      <div><small>Open invoices</small><b className="art-mono">4</b></div>
                    </div>
                    <div className="art-bars" data-spot="chart">{BARS.map((b, i) => <i key={i} style={{ height: `${b}%` }} />)}</div>
                  </div>
                )}
              </div>
            </div>

            <div className="art-side">
              <div className="art-win art-session" style={at(540, 24, 156)}>
                <small>Session</small>
                {[['CDP', 'connected'], ['Profile', 'signed in'], ['Stealth', 'on'], ['Recording', 'on']].map(([k, val]) => (
                  <div key={k}>{k === 'Recording' ? <i className="art-rec" /> : <CheckCircle weight="fill" />}<b>{k}</b><span>{val}</span></div>
                ))}
              </div>
              <div className="art-win art-watch" style={at(540, 184, 156)} data-human={human || undefined}>
                <small>Live view</small>
                <div><i className="art-live" /><b>{human ? 'you are driving' : 'watching'}</b></div>
                <button type="button" tabIndex={-1} data-spot="take" data-hot={step === 6 || undefined}>{human ? 'Hand back' : 'Take over'}</button>
              </div>
            </div>
            <i className="art-door" data-spot="door" />
            <Cursor stage={stage} to={agentAt} name="agent" tone="agent" click={step === 2 || step === 4} away={human} />
            <Cursor stage={stage} to={youAt} name="you" tone="you" click={step === 6 || step === 8} away={step < 5 || step === 9} />
          </>
        );
      }}
    </Stage>
  );
}

// newest at the bottom; the list moves up one row when a job is picked up (steps 2 and 4)
const JOBS: [string, string, string, number, number][] = [
  // who · what · how long · starts at step · ends at step
  ['claude', 'fix flaky auth test', '1m 12s', -1, -1],
  ['codex', 'add retries to webhook sender', '2m 03s', -1, -1],
  ['cursor', 'bump deps and regenerate lockfile', '0m 48s', -1, 1],
  ['claude', 'refactor billing events', '1m 37s', -1, -1],
  ['you', 'release 0.14.0', '1m 26s', -1, 3],
  ['codex', 'cache the docs build', '', 2, 99],
  ['claude', 'split the slow e2e suite', '', 4, 99],
];

/** CI Runners: agents push all day; every job runs in its own fresh sandbox, billed by the second. */
function RunnersArt() {
  const S = SPOTS.runners;
  return (
    <Stage
      id="runners"
      label="A queue of CI jobs pushed by coding agents, each running in its own fresh sandbox"
      tags={(step) => {
        const who: (string | false)[] = [step >= 4 && 'claude', step >= 2 && 'codex', step < 1 && 'cursor', false, step < 3 && 'you'];
        return S.pods.map(([x, y], i) => <Tag key={i} x={x} y={y + 38} name={who[i] || 'free'} on={!!who[i]} />);
      }}
    >
      {(step) => {
        const top = step >= 4 ? 2 : step >= 2 ? 1 : 0;
        return (
          <>
            <div className="art-win art-jobs" style={at(28, 26, 664)}>
              <div className="art-bar"><b>Pushes today</b><span className="art-mono">runs-on: platinum-4vcpu-ubuntu-2404</span></div>
              <div className="art-jobs-view">
                <div className="art-jobs-list" style={{ '--top': top } as React.CSSProperties}>
                  {JOBS.map(([who, what, time, from, to], i) => {
                    const run = step >= from && (to === 99 || step < to);
                    return (
                      <div key={i} className="art-job" data-run={run || undefined}>
                        {run ? <CircleNotch weight="bold" className="art-spin" /> : <CheckCircle weight="fill" />}
                        <span className="art-who">{AGENT_MARK[who] ? <Mark src={`agents/${who}`} /> : <UserCircle weight="fill" />}{who}</span>
                        <b>{what}</b>
                        <small>fresh sandbox</small>
                        <span className="art-mono">{run ? 'running' : time}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
            <div className="art-price" style={at(28, 421, 664)}>
              <span>One 4-vCPU minute</span>
              <b className="art-mono">Platinum $0.00504</b>
              <span className="art-mono">GitHub-hosted $0.012</span>
              <strong>about 2× cheaper</strong>
            </div>
          </>
        );
      }}
    </Stage>
  );
}

/** AI Gateway: one OpenAI-compatible endpoint in front of many models, with failover between providers. */
function GatewayArt() {
  const S = SPOTS['ai-gateway'];
  const models = [
    ['DeepSeek V4.1 Flash', 'deepseek-v4.1-flash', 'providers/deepseek'],
    ['GLM 5.3 Flash', 'glm-5.3-flash', 'providers/zai'],
    ['Amazon Ergo', 'ergo-1.0', 'providers/amazon-bedrock'],
  ];
  return (
    <Stage
      id="ai-gateway"
      label="Agents call one OpenAI-compatible endpoint that routes to several models, with failover between providers"
      tags={(step) => (
        <>
          <Tag x={S.callers[0][0]} y={S.callers[0][1] + 38} name="agent" />
          <Tag x={S.callers[1][0]} y={S.callers[1][1] + 38} name="your app" />
          <div className="art-tag art-gate" style={at(S.gate[0], S.gate[1] + 62)} data-on><b>AI Gateway</b><span className="art-mono">/v1/inference</span><span>OpenAI-compatible</span></div>
          {models.map(([name, id, logo], i) => (
            <div key={id} className="art-tag art-model" style={at(S.models[i][0] + 44, S.models[i][1] - 26)} data-on data-hot={(step >= i * 3 + 2 && step < i * 3 + 4 && step < 9) || undefined}>
              <b><Mark src={logo} />{name}</b><span className="art-mono">{id}</span>
            </div>
          ))}
        </>
      )}
    >
      {() => <p className="art-note" style={at(28, 368, 300)}>Every response carries its cost: <code>usage.cost</code>, in USD</p>}
    </Stage>
  );
}

const ART: Record<string, () => React.ReactElement> = {
  sandboxes: SandboxesArt,
  volumes: VolumesArt,
  browsers: BrowsersArt,
  runners: RunnersArt,
  'ai-gateway': GatewayArt,
};

export default function ProductArt({ id }: { id: string }) {
  const Art = ART[id];
  return Art ? <Art /> : null;
}
