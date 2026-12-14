// One illustration per product on the home page (owner call, 2026-12-14: show what each product is for, not SDK
// code). Static inline SVG on a 720 × 340 canvas, drawn with the --pt-* tokens so both themes work; the violet
// accent marks what is live. The pictures are illustrative: names and numbers in them are examples, not claims.

const W = 720;
const H = 340;

const C = {
  panel: 'var(--pt-900)',
  deep: 'var(--pt-950)',
  line: 'var(--pt-700)',
  hair: 'var(--pt-800)',
  text: 'var(--pt-100)',
  dim: 'var(--pt-400)',
  mute: 'var(--pt-500)',
  accent: 'var(--pt-accent)',
};
const MONO = 'var(--font-mono), ui-monospace, Menlo, monospace';
const SANS = 'var(--font-inter), Inter, system-ui, sans-serif';

function Frame({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} className="mx-art" preserveAspectRatio="xMidYMid meet">
      <rect x="0.5" y="0.5" width={W - 1} height={H - 1} fill={C.deep} stroke={C.hair} />
      {children}
    </svg>
  );
}

function Box({ x, y, w, h, live = false, fill = C.panel }: { x: number; y: number; w: number; h: number; live?: boolean; fill?: string }) {
  return <rect x={x} y={y} width={w} height={h} fill={fill} stroke={live ? C.accent : C.line} />;
}

function T({ x, y, children, size = 12, color = C.text, mono = false, anchor = 'start', weight = 400 }: {
  x: number; y: number; children: React.ReactNode; size?: number; color?: string; mono?: boolean; anchor?: 'start' | 'middle' | 'end'; weight?: number;
}) {
  return (
    <text x={x} y={y} fontSize={size} fill={color} fontFamily={mono ? MONO : SANS} textAnchor={anchor} fontWeight={weight}>
      {children}
    </text>
  );
}

const Dot = ({ x, y, live = true }: { x: number; y: number; live?: boolean }) => (
  <circle cx={x} cy={y} r={3.5} fill={live ? C.accent : 'none'} stroke={live ? C.accent : C.mute} />
);

/** Sandboxes: one agent's computer, running its code, forked into three identical copies. */
function SandboxesArt() {
  const copies = [40, 130, 220];
  return (
    <Frame label="An agent's sandbox running code, forked into three identical sandboxes">
      <Box x={40} y={40} w={330} h={260} live />
      <Dot x={60} y={64} />
      <T x={72} y={68} weight={500}>sbx-agent-01</T>
      <T x={350} y={68} anchor="end" color={C.dim} size={11}>running · own kernel</T>
      <line x1={40} y1={84} x2={370} y2={84} stroke={C.hair} />
      {[
        ['$ git clone repo && cd repo', C.text],
        ['$ pip install -r requirements.txt', C.text],
        ['  installed 42 packages', C.mute],
        ['$ python agent.py --task fix-tests', C.text],
        ['  reading 18 files…', C.mute],
        ['  3 tests fixed, all passing', C.dim],
      ].map(([l, c], i) => (
        <T key={i} x={60} y={112 + i * 26} mono size={12} color={c}>{l}</T>
      ))}
      <T x={60} y={282} size={11} color={C.mute}>2 vCPU · 4 GiB · started in under a second</T>

      <path d={`M370 170 C 430 170, 430 ${copies[0] + 40}, 470 ${copies[0] + 40}`} fill="none" stroke={C.accent} />
      <path d={`M370 170 C 430 170, 430 ${copies[1] + 40}, 470 ${copies[1] + 40}`} fill="none" stroke={C.accent} />
      <path d={`M370 170 C 430 170, 430 ${copies[2] + 40}, 470 ${copies[2] + 40}`} fill="none" stroke={C.accent} />
      <rect x={398} y={158} width={44} height={22} fill={C.deep} stroke={C.accent} />
      <T x={420} y={173} anchor="middle" size={11} color={C.accent} mono>fork</T>
      {copies.map((y, i) => (
        <g key={y}>
          <Box x={470} y={y} w={210} h={80} />
          <Dot x={490} y={y + 24} />
          <T x={502} y={y + 28} weight={500}>{`sbx-agent-0${i + 2}`}</T>
          <T x={490} y={y + 54} size={11} color={C.dim}>{['try approach A', 'try approach B', 'try approach C'][i]}</T>
          <T x={665} y={y + 28} anchor="end" size={11} color={C.mute}>same disk</T>
        </g>
      ))}
    </Frame>
  );
}

/** Volumes: one drive, mounted by three sandboxes at once, with its history and an S3 view. */
function VolumesArt() {
  const sbx = [50, 135, 220];
  return (
    <Frame label="One volume mounted by three sandboxes, with a history of commits and an S3 bucket view">
      {sbx.map((y, i) => (
        <g key={y}>
          <Box x={40} y={y} w={150} h={64} />
          <Dot x={58} y={y + 22} />
          <T x={70} y={y + 26} weight={500}>{`agent-${i + 1}`}</T>
          <T x={58} y={y + 48} size={11} color={C.mute} mono>/data</T>
          <path d={`M190 ${y + 32} C 230 ${y + 32}, 230 170, 270 170`} fill="none" stroke={C.accent} />
        </g>
      ))}
      <Box x={270} y={40} w={260} h={260} live />
      <T x={290} y={68} weight={500}>volume · data</T>
      <T x={510} y={68} anchor="end" size={11} color={C.dim}>3 mounts</T>
      <line x1={270} y1={84} x2={530} y2={84} stroke={C.hair} />
      <T x={290} y={106} size={11} color={C.mute}>History</T>
      {[
        ['c42', 'agent-3 wrote report.md', true],
        ['c41', 'agent-1 updated data.csv', false],
        ['c40', 'agent-2 deleted tmp/', false],
        ['c39', 'tag: before-cleanup', false],
      ].map(([id, msg, head], i) => (
        <g key={String(id)}>
          <circle cx={296} cy={128 + i * 34} r={4} fill={head ? C.accent : C.deep} stroke={head ? C.accent : C.line} />
          {i < 3 && <line x1={296} y1={132 + i * 34} x2={296} y2={158 + i * 34} stroke={C.line} />}
          <T x={310} y={132 + i * 34} mono size={11} color={C.mute}>{String(id)}</T>
          <T x={342} y={132 + i * 34} size={12} color={head ? C.text : C.dim}>{String(msg)}</T>
        </g>
      ))}
      <T x={290} y={282} size={11} color={C.mute}>Undo anything: go back to any commit</T>

      <path d="M530 170 L 570 170" stroke={C.line} strokeDasharray="4 4" />
      <Box x={570} y={130} w={110} h={80} />
      <T x={625} y={162} anchor="middle" weight={500}>S3 bucket</T>
      <T x={625} y={184} anchor="middle" size={11} color={C.mute} mono>s3://data</T>
    </Frame>
  );
}

/** Browsers: a real browser an agent drives, presenting one consistent desktop, through a residential exit, past Turnstile. */
function BrowsersArt() {
  return (
    <Frame label="A browser an agent drives, presenting one consistent desktop fingerprint through a residential exit, passing Cloudflare Turnstile">
      <Box x={40} y={30} w={470} h={280} live />
      <line x1={40} y1={62} x2={510} y2={62} stroke={C.hair} />
      {[0, 1, 2].map((i) => <circle key={i} cx={60 + i * 14} cy={46} r={4} fill="none" stroke={C.line} />)}
      <rect x={110} y={38} width={380} height={16} fill={C.deep} stroke={C.hair} />
      <T x={120} y={50} size={10} mono color={C.dim}>app.example.com/dashboard</T>
      <rect x={60} y={80} width={120} height={210} fill={C.deep} stroke={C.hair} />
      {[0, 1, 2, 3, 4].map((i) => <rect key={i} x={74} y={98 + i * 24} width={i === 1 ? 70 : 88} height={8} fill={i === 1 ? C.accent : C.hair} />)}
      <T x={200} y={98} weight={500}>Invoices</T>
      {[0, 1, 2, 3].map((i) => (
        <g key={i}>
          <rect x={200} y={114 + i * 36} width={290} height={28} fill={C.deep} stroke={C.hair} />
          <rect x={212} y={124 + i * 36} width={110} height={8} fill={C.line} />
          <rect x={440} y={124 + i * 36} width={38} height={8} fill={i === 2 ? C.accent : C.line} />
        </g>
      ))}
      <path d="M452 196 l0 18 l5 -5 l4 9 l4 -2 l-4 -9 l7 0 z" fill={C.text} stroke={C.deep} />
      <rect x={470} y={214} width={44} height={18} fill={C.accent} />
      <T x={492} y={227} anchor="middle" size={10} color={C.deep} weight={600}>agent</T>

      <Box x={540} y={30} w={140} h={170} />
      <T x={556} y={54} size={11} color={C.mute}>What sites see</T>
      {[
        ['Chrome', 'not headless'],
        ['Windows', 'DE · de-DE'],
        ['Exit', 'residential'],
        ['Requests', 'signed'],
      ].map(([k, v], i) => (
        <g key={k}>
          <path d={`M556 ${76 + i * 30} l3 3 l6 -7`} fill="none" stroke={C.accent} strokeWidth={1.5} />
          <T x={572} y={80 + i * 30} size={11} weight={500}>{k}</T>
          <T x={572} y={94 + i * 30} size={10} color={C.mute}>{v}</T>
        </g>
      ))}

      <Box x={540} y={220} w={140} h={90} live />
      <T x={556} y={244} size={11} color={C.mute}>Cloudflare Turnstile</T>
      <rect x={556} y={258} width={16} height={16} fill={C.accent} />
      <path d="M559 266 l3 3 l7 -7" fill="none" stroke={C.deep} strokeWidth={1.6} />
      <T x={580} y={271} size={12} weight={500}>passed</T>
      <T x={556} y={296} size={10} color={C.mute}>clicked by the browser</T>
    </Frame>
  );
}

/** CI Runners: agents push all day; every job runs in its own fresh sandbox, billed by the second. */
function RunnersArt() {
  const jobs: [string, string, string, 'pass' | 'run' | 'queue'][] = [
    ['claude', 'fix flaky auth test', '1m 12s', 'pass'],
    ['codex', 'add retries to webhook sender', '2m 03s', 'pass'],
    ['cursor', 'bump deps and regenerate lockfile', '0m 48s', 'run'],
    ['claude', 'refactor billing events', '1m 37s', 'pass'],
    ['you', 'release 0.14.0', '', 'run'],
  ];
  return (
    <Frame label="A queue of CI jobs pushed by coding agents, each running in its own fresh sandbox">
      <T x={40} y={46} weight={500}>Pushes today</T>
      <T x={680} y={46} anchor="end" size={11} color={C.dim} mono>runs-on: platinum-4vcpu-ubuntu-2404</T>
      <line x1={40} y1={62} x2={680} y2={62} stroke={C.hair} />
      {jobs.map(([who, msg, t, s], i) => {
        const y = 76 + i * 40;
        const live = s === 'run';
        return (
          <g key={i}>
            <rect x={40} y={y} width={640} height={32} fill={live ? C.panel : C.deep} stroke={live ? C.accent : C.hair} />
            {s === 'pass' && <path d={`M56 ${y + 16} l4 4 l8 -9`} fill="none" stroke={C.text} strokeWidth={1.6} />}
            {s === 'run' && <circle cx={62} cy={y + 16} r={4} fill={C.accent} />}
            {s === 'queue' && <circle cx={62} cy={y + 16} r={4} fill="none" stroke={C.mute} />}
            <T x={82} y={y + 20} size={11} mono color={C.dim}>{who}</T>
            <T x={150} y={y + 20} size={12} color={s === 'queue' ? C.mute : C.text}>{msg}</T>
            <T x={540} y={y + 20} size={11} color={C.mute}>{s === 'queue' ? 'queued' : 'fresh sandbox'}</T>
            <T x={666} y={y + 20} size={11} mono color={C.dim} anchor="end">{s === 'run' ? 'running' : t}</T>
          </g>
        );
      })}
      <line x1={40} y1={286} x2={680} y2={286} stroke={C.hair} />
      <T x={40} y={312} size={11} color={C.mute}>One 4-vCPU minute</T>
      <T x={180} y={312} size={12} weight={500} color={C.accent} mono>Platinum $0.00504</T>
      <T x={340} y={312} size={12} color={C.dim} mono>GitHub-hosted $0.012</T>
      <T x={680} y={312} size={12} weight={500} anchor="end">about 2× cheaper</T>
    </Frame>
  );
}

/** AI Gateway: one OpenAI-compatible endpoint in front of many models, with failover between providers. */
function GatewayArt() {
  const models = [
    ['DeepSeek V4.1 Flash', 'deepseek-v4.1-flash'],
    ['GLM 5.3 Flash', 'glm-5.3-flash'],
    ['Amazon Ergo', 'ergo-1.0'],
  ];
  return (
    <Frame label="Agents call one OpenAI-compatible endpoint that routes to several models, with failover between providers">
      {['agent', 'your app'].map((n, i) => (
        <g key={n}>
          <Box x={40} y={100 + i * 90} w={130} h={56} />
          <T x={105} y={133 + i * 90} anchor="middle" weight={500}>{n}</T>
          <path d={`M170 ${128 + i * 90} C 210 ${128 + i * 90}, 210 170, 250 170`} fill="none" stroke={C.accent} />
        </g>
      ))}
      <Box x={250} y={110} w={190} h={120} live />
      <T x={345} y={150} anchor="middle" weight={500} size={14}>AI Gateway</T>
      <T x={345} y={174} anchor="middle" mono size={11} color={C.dim}>/v1/inference</T>
      <T x={345} y={204} anchor="middle" size={11} color={C.mute}>OpenAI-compatible</T>
      {models.map(([name, id], i) => {
        const y = 50 + i * 92;
        return (
          <g key={id}>
            <path d={`M440 170 C 480 170, 480 ${y + 32}, 520 ${y + 32}`} fill="none" stroke={i === 0 ? C.accent : C.line} />
            <Box x={520} y={y} w={160} h={64} live={i === 0} />
            <T x={536} y={y + 26} weight={500}>{name}</T>
            <T x={536} y={y + 48} mono size={10} color={C.mute}>{id}</T>
          </g>
        );
      })}
      <T x={40} y={300} size={11} color={C.mute}>Every response carries its cost: usage.cost, in USD</T>
    </Frame>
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
