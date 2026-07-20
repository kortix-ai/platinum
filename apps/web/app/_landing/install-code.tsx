'use client';

// Tabbed install snippet — CLI / TypeScript / Python / MCP / Skill. Pure local
// state. The copy button (where a dead "shell" language label used to be)
// copies each tab's BOOTSTRAP payload, not the on-screen showcase text:
// cli/ts/py → their one install command, mcp → the raw JSON config, skill →
// its two commands. Display code stays verbatim from docs/cli.md.

import { useEffect, useRef, useState } from 'react';

type Tab = 'cli' | 'ts' | 'py' | 'mcp' | 'skill';

const STR = { color: 'var(--pt-400)' };

const SNIPPETS: Record<Tab, { code: React.ReactNode; copy: string }> = {
  cli: {
    // the essentials — every command verbatim from docs/cli.md
    code: (
      <>
        <span className="pt-kw">npm</span> install -g @platinum-dev/cli{'\n'}
        <span className="pt-kw">pt</span> init{'\n'}
        <span className="pt-kw">pt</span> sandbox create -t pt-base
      </>
    ),
    // install only — pt init is interactive, so pasting the whole block
    // would feed the next line into its prompt
    copy: 'npm install -g @platinum-dev/cli',
  },
  ts: {
    code: (
      <>
        <span className="pt-mute">{'// npm i @platinum-dev/sdk'}</span>{'\n'}
        <span className="pt-kw">import</span> {'{'} Platinum {'}'} <span className="pt-kw">from</span> <span style={STR}>{'"@platinum-dev/sdk"'}</span>;{'\n'}
        <span className="pt-kw">const</span> dn  = <span className="pt-kw">new</span> Platinum({'{'} token: <span className="pt-mute">process.env.</span>PT_TOKEN {'}'});{'\n'}
        <span className="pt-kw">const</span> sbx = <span className="pt-kw">await</span> dn.sandboxes.create({'{'} template: <span style={STR}>{'"pt-base"'}</span> {'}'});
      </>
    ),
    copy: 'npm i @platinum-dev/sdk',
  },
  py: {
    code: (
      <>
        <span className="pt-mute"># pip install platinum-sdk</span>{'\n'}
        <span className="pt-kw">from</span> platinum <span className="pt-kw">import</span> Platinum{'\n'}
        dn  = Platinum()  <span className="pt-mute"># PT_TOKEN / PT_API_URL from env</span>{'\n'}
        sbx = dn.sandboxes.create(template=<span style={STR}>{'"pt-base"'}</span>, wait_for_running=<span className="pt-kw">True</span>)
      </>
    ),
    copy: 'pip install platinum-sdk',
  },
  mcp: {
    code: (
      <>
        {'{'}{'\n'}
        {'  '}<span style={STR}>{'"mcpServers"'}</span>: {'{'}{'\n'}
        {'    '}<span style={STR}>{'"platinum"'}</span>: {'{'}{'\n'}
        {'      '}<span style={STR}>{'"command"'}</span>: <span style={STR}>{'"npx"'}</span>,{'\n'}
        {'      '}<span style={STR}>{'"args"'}</span>: [<span style={STR}>{'"@platinum-dev/mcp"'}</span>]{'\n'}
        {'    '}{'}'}{'\n'}
        {'  '}{'}'}{'\n'}
        {'}'}
      </>
    ),
    copy: JSON.stringify({ mcpServers: { platinum: { command: 'npx', args: ['@platinum-dev/mcp'] } } }, null, 2),
  },
  skill: {
    code: (
      <>
        <span className="pt-kw">mkdir</span> -p .claude/skills/platinum{'\n'}
        <span className="pt-kw">cp</span> skills/platinum/SKILL.md .claude/skills/platinum/
      </>
    ),
    copy: 'mkdir -p .claude/skills/platinum\ncp skills/platinum/SKILL.md .claude/skills/platinum/',
  },
};

const tabs: { id: Tab; label: string }[] = [
  { id: 'cli',   label: 'CLI'        },
  { id: 'ts',    label: 'TypeScript' },
  { id: 'py',    label: 'Python'     },
  { id: 'mcp',   label: 'MCP'        },
  { id: 'skill', label: 'Skill'      },
];

export default function InstallCode() {
  const [active, setActive] = useState<Tab>('cli');
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  const copy = () => {
    navigator.clipboard?.writeText(SNIPPETS[active].copy).then(() => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    });
  };

  const snippet = SNIPPETS[active];

  return (
    <div>
      <div className="flex" style={{ borderBottom: '1px solid var(--pt-800)', overflowX: 'auto', scrollbarWidth: 'none' }}>
        {tabs.map(t => (
          <button
            key={t.id}
            onClick={() => { setActive(t.id); setCopied(false); }}
            className="px-4 py-2.5 text-[11px] tracking-[0.16em] uppercase transition-colors"
            style={{
              color: active === t.id ? 'var(--pt-100)' : 'var(--pt-500)',
              borderBottom: active === t.id ? '1px solid var(--pt-100)' : '1px solid transparent',
              marginBottom: '-1px',
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            {t.label}
          </button>
        ))}
        <div className="flex-1" />
        <button
          onClick={copy}
          data-copied={copied}
          className="pt-copy-btn px-4 py-2.5 text-[10px] uppercase tracking-[0.16em]"
          aria-label="Copy to clipboard"
        >
          {copied ? '✓ copied' : 'copy'}
        </button>
      </div>
      {/* code sits directly in the frame — one box, one hairline, no stage.
          Lines wrap like a real terminal instead of scrolling. */}
      <pre className="pt-code">
        <code>{snippet.code}</code>
      </pre>
    </div>
  );
}
