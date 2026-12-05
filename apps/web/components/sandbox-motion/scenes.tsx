// Sandbox scenes: small isometric diagrams that move only to show a real state change (a sandbox boots, a stop saves
// its memory, a fork boots a copy, a call wakes a stopped sandbox). Server components: inline SVG with its own CSS
// keyframes, no client JS. Every element's attributes are the scene's REST frame, which is what reduced motion and a
// still cover show; the keyframes add the loop when the wrapper is playing (`.sx-play`, or `.sx-hover:hover` above
// it for a blog card). State names are the API's own (docs/sandboxes-lifecycle.md "Know the states"), set in the
// mono face because they are code; the violet marks a running sandbox, as it does on the landing.
import { Box, Label, Shadow, Slab, iso, type P3 } from './iso';
import './sandbox-motion.css';

import { SCENES, type SceneName } from './scene-names';
export { SCENES, type SceneName };

// ── the timeline helper ──────────────────────────────────────────────────────────────────────────────────────────
type Frame = readonly [number, string];
const EASE = 'cubic-bezier(.22,1,.36,1)';

/** One animated part: `.sx-<scene> .<cls>` runs `frames` over `dur` seconds, forever, while the scene plays. */
function kf(scene: string, cls: string, dur: number, frames: Frame[], ease = EASE, sub = ''): string {
  const name = `sx-${scene}-${cls}`;
  const sel = `.sx-play.sx-${scene} .${cls}${sub}, .sx-hover:hover .sx-${scene} .${cls}${sub}`;
  const body = frames.map(([p, css]) => `${p}%{${css}}`).join('');
  return `${sel}{animation:${name} ${dur}s ${ease} infinite}@keyframes ${name}{${body}}`;
}

/** Opacity on in [a, b] (percent of the loop), with a short fade either side. */
function shown(a: number, b: number, fade = 2): Frame[] {
  const f: Frame[] = [];
  if (a > 0) f.push([0, 'opacity:0'], [a, 'opacity:0'], [Math.min(a + fade, b), 'opacity:1']);
  else f.push([0, 'opacity:1']);
  if (b < 100) f.push([Math.max(b - fade, a), 'opacity:1'], [b, 'opacity:0'], [100, 'opacity:0']);
  else f.push([100, 'opacity:1']);
  return f;
}

/** A translate in SVG user units from a grid offset, for moving a part between two places. */
const tr = (d: P3) => {
  const [x, y] = iso(d);
  return `transform:translate(${x.toFixed(1)}px,${y.toFixed(1)}px)`;
};

/** A footprint of w × d centred on the diagonal slot k (screen x = 52·k px, on the ground line). */
const slot = (k: number, w = 1.6, d = 1.6, z = 0): P3 => [k - w / 2, -k - d / 2, z];

/** A state label under slot k: one <text> per state, each shown in its window; `rest` is the one a still frame shows. */
function States({ k, cls, states, rest, dy = 58 }: { k: number; cls: string; states: { name: string; run?: boolean }[]; rest: number; dy?: number }) {
  return (
    <>
      {states.map((s, i) => (
        <Label key={i} at={[k, -k, 0]} dy={dy} className={`sx-state ${s.run ? 'sx-run' : ''} ${cls}-${i}`}>
          <tspan opacity={i === rest ? 1 : 0}>{s.name}</tspan>
        </Label>
      ))}
    </>
  );
}

/** A caption under slot k in the text face (what the object is, not its state). */
const Name = ({ k, children, dy = 80 }: { k: number; children: string; dy?: number }) => (
  <Label at={[k, -k, 0]} dy={dy} className="sx-name">
    {children}
  </Label>
);

/** A dashed track between two slots, on the ground. */
function Track({ a, b, z = 0 }: { a: number; b: number; z?: number }) {
  const [x1, y1] = iso([a, -a, z]);
  const [x2, y2] = iso([b, -b, z]);
  return <line className="sx-track" x1={x1} y1={y1} x2={x2} y2={y2} />;
}

/** A small token that travels along a track (a request, a block of memory, an image layer). */
function Token({ k, z = 0, cls, accent = false }: { k: number; z?: number; cls: string; accent?: boolean }) {
  return <Box at={slot(k, 0.42, 0.42, z)} size={[0.42, 0.42, 0.42]} className={`sx-token ${accent ? 'sx-token-run' : ''} ${cls}`} />;
}

// state windows by tspan: each label's <tspan> carries the opacity, so the keyframes target `.<cls>-<i> tspan`
const stateCss = (scene: string, cls: string, dur: number, windows: [number, number][]) =>
  windows.map(([a, b], i) => kf(scene, `${cls}-${i}`, dur, shown(a, b), EASE, ' tspan')).join('');

// ── the scenes ───────────────────────────────────────────────────────────────────────────────────────────────────

/** create: a template's layers stream into a new sandbox, which boots: provisioning → running. */
function Create() {
  const D = 6;
  const css =
    kf('create', 'c-box', D, [[0, 'opacity:0;transform:translateY(-18px)'], [12, 'opacity:0;transform:translateY(-18px)'], [44, 'opacity:1;transform:translateY(0)'], [92, 'opacity:1;transform:translateY(0)'], [100, 'opacity:0;transform:translateY(0)']]) +
    kf('create', 'c-ghost', D, shown(0, 46)) +
    kf('create', 'c-lit', D, shown(48, 94)) +
    [0, 1, 2].map((i) => kf('create', `c-tok${i}`, D, [[0, `opacity:0;${tr([0, 0, 0])}`], [10 + i * 8, `opacity:0;${tr([0, 0, 0])}`], [12 + i * 8, `opacity:1;${tr([0, 0, 0])}`], [30 + i * 8, `opacity:1;${tr([3.6, -3.6, 0])}`], [33 + i * 8, `opacity:0;${tr([3.6, -3.6, 0])}`], [100, 'opacity:0']], 'linear')).join('') +
    stateCss('create', 'c-st', D, [[10, 48], [48, 94]]);
  return (
    <Scene id="create" css={css} title="Create a sandbox" desc="A template's layers stream into a new sandbox, which goes from provisioning to running.">
      <Shadow at={[-2.2 - 0.8, 2.2 - 0.8]} size={[1.6, 1.6]} />
      <Slab at={slot(-2.2, 1.6, 1.6, 0)} size={[1.6, 1.6]} rules={2} />
      <Slab at={slot(-2.2, 1.6, 1.6, 0.3)} size={[1.6, 1.6]} rules={2} />
      <Slab at={slot(-2.2, 1.6, 1.6, 0.6)} size={[1.6, 1.6]} rules={2} />
      <Name k={-2.2} dy={58}>template</Name>
      <Track a={-1.2} b={1.0} />
      {[0, 1, 2].map((i) => (
        <g key={i} className={`c-tok${i}`} opacity={0}>
          <Token k={-2.0} z={0.2} cls="" />
        </g>
      ))}
      <Shadow at={[1.8 - 0.8, -1.8 - 0.8]} size={[1.6, 1.6]} />
      <Box at={slot(1.8)} size={[1.6, 1.6, 1.2]} className="sx-ghost c-ghost" />
      <g className="c-box">
        <Box at={slot(1.8)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx" />
        <Box at={slot(1.8)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx sx-lit c-lit" />
      </g>
      <States k={1.8} cls="c-st" rest={1} states={[{ name: 'provisioning' }, { name: 'running', run: true }]} />
    </Scene>
  );
}

/** stop: a running sandbox's memory moves to storage on stop, and comes back on start. */
function Stop() {
  const D = 10;
  const mem = (a: number, b: number) => [[0, tr([0, 0, 0])], [a, tr([0, 0, 0])], [a + 10, tr([3.4, -3.4, -0.98])], [b, tr([3.4, -3.4, -0.98])], [b + 10, tr([0, 0, 0])], [100, tr([0, 0, 0])]] as Frame[];
  const css =
    kf('stop', 's-mem', D, mem(22, 58)) +
    kf('stop', 's-lit', D, [[0, 'opacity:1'], [24, 'opacity:1'], [30, 'opacity:0'], [64, 'opacity:0'], [72, 'opacity:1'], [100, 'opacity:1']]) +
    kf('stop', 's-memrun', D, [[0, 'opacity:1'], [24, 'opacity:1'], [30, 'opacity:0'], [64, 'opacity:0'], [70, 'opacity:1'], [100, 'opacity:1']]) +
    kf('stop', 's-disk', D, [[0, 'opacity:.55'], [30, 'opacity:.55'], [34, 'opacity:1'], [62, 'opacity:1'], [68, 'opacity:.55'], [100, 'opacity:.55']]) +
    stateCss('stop', 's-st', D, [[0, 22], [22, 32], [32, 58], [58, 70], [70, 100]]) +
    kf('stop', 's-bill', D, shown(32, 58));
  return (
    <Scene id="stop" css={css} title="Stop keeps memory" desc="Stopping a sandbox saves its memory and processes beside its disk; starting it brings them back.">
      <Shadow at={[-1.6 - 0.8, 1.6 - 0.8]} size={[1.6, 1.6]} />
      <Box at={slot(-1.6)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx" />
      <Box at={slot(-1.6)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx sx-lit s-lit" />
      <Track a={-0.5} b={0.9} />
      <Shadow at={[1.8 - 1, -1.8 - 1]} size={[2, 2]} />
      <g className="s-disk" opacity={0.55}>
        <Slab at={slot(1.8, 2, 2, 0)} size={[2, 2]} />
      </g>
      <g className="s-mem">
        <Box at={slot(-1.6, 0.6, 0.6, 1.2)} size={[0.6, 0.6, 0.36]} className="sx-token" />
        <Box at={slot(-1.6, 0.6, 0.6, 1.2)} size={[0.6, 0.6, 0.36]} className="sx-token sx-token-run s-memrun" />
      </g>
      <States k={-1.6} cls="s-st" rest={0} states={[{ name: 'running', run: true }, { name: 'stopping' }, { name: 'stopped' }, { name: 'starting' }, { name: 'running', run: true }]} />
      <Name k={1.8} dy={58}>memory + disk</Name>
      <g className="s-bill" opacity={0}>
        <Name k={1.8} dy={78}>only the disk bills</Name>
      </g>
    </Scene>
  );
}

/** fork: a running sandbox is snapshotted and a copy boots beside it; the source keeps running. */
function Fork() {
  const D = 8;
  const css =
    kf('fork', 'f-copy', D, [[0, `opacity:0;${tr([0, 0, 0])}`], [14, `opacity:0;${tr([0, 0, 0])}`], [18, `opacity:.6;${tr([0, 0, 0])}`], [44, `opacity:1;${tr([3.4, -3.4, 0])}`], [92, `opacity:1;${tr([3.4, -3.4, 0])}`], [100, `opacity:0;${tr([3.4, -3.4, 0])}`]]) +
    kf('fork', 'f-lit', D, shown(52, 92)) +
    kf('fork', 'f-snap', D, [[0, 'opacity:0'], [6, 'opacity:0'], [10, 'opacity:1'], [20, 'opacity:1'], [26, 'opacity:0'], [100, 'opacity:0']]) +
    stateCss('fork', 'f-st', D, [[18, 52], [52, 92]]);
  return (
    <Scene id="fork" css={css} title="Fork a sandbox" desc="A running sandbox is snapshotted and a copy boots beside it, from resuming to running. The source keeps running.">
      <Shadow at={[-1.7 - 0.8, 1.7 - 0.8]} size={[1.6, 1.6]} />
      <Box at={slot(-1.7)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx sx-lit" />
      <g className="f-snap" opacity={0}>
        <Box at={slot(-1.7, 1.9, 1.9, -0.06)} size={[1.9, 1.9, 1.38]} className="sx-ghost sx-flash" />
      </g>
      <Label at={[-1.7, 1.7, 0]} dy={58} className="sx-state sx-run">running</Label>
      <Name k={-1.7}>source</Name>
      <Track a={-0.6} b={0.6} />
      <Box at={slot(1.7)} size={[1.6, 1.6, 1.2]} className="sx-ghost" />
      <g className="f-copy">
        <Box at={slot(-1.7)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx" />
        <Box at={slot(-1.7)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx sx-lit f-lit" />
      </g>
      <States k={1.7} cls="f-st" rest={1} states={[{ name: 'resuming' }, { name: 'running', run: true }]} />
      <Name k={1.7}>copy</Name>
    </Scene>
  );
}

/** clone: a snapshot of one sandbox starts many copies of a prepared state. */
function Clone() {
  const D = 9;
  const ks = [1.5, 2.9, 4.3];
  const css =
    kf('clone', 'k-snap', D, [[0, 'opacity:.35'], [6, 'opacity:.35'], [16, 'opacity:1'], [96, 'opacity:1'], [100, 'opacity:.35']]) +
    ks.map((_, i) => kf('clone', `k-c${i}`, D, [[0, 'opacity:0;transform:translateY(-14px)'], [22 + i * 12, 'opacity:0;transform:translateY(-14px)'], [34 + i * 12, 'opacity:1;transform:translateY(0)'], [94, 'opacity:1;transform:translateY(0)'], [100, 'opacity:0;transform:translateY(0)']])).join('') +
    ks.map((_, i) => kf('clone', `k-l${i}`, D, shown(36 + i * 12, 94))).join('');
  return (
    <Scene id="clone" css={css} title="Snapshot and clone" desc="A snapshot of one sandbox starts many copies of the same prepared state.">
      <Shadow at={[-3 - 0.7, 3 - 0.7]} size={[1.4, 1.4]} />
      <Box at={slot(-3, 1.4, 1.4)} size={[1.4, 1.4, 1.05]} mark className="sx-sbx sx-lit" />
      <Name k={-3} dy={56}>sandbox</Name>
      <Track a={-2.1} b={-1.0} />
      <g className="k-snap" opacity={1}>
        <Slab at={slot(-0.4, 1.4, 1.4, 0)} size={[1.4, 1.4]} />
      </g>
      <Name k={-0.4} dy={56}>snapshot</Name>
      <Track a={0.3} b={0.9} />
      {ks.map((k, i) => (
        <g key={k}>
          <Box at={slot(k, 1.1, 1.1)} size={[1.1, 1.1, 0.82]} className="sx-ghost" />
          <g className={`k-c${i}`}>
            <Box at={slot(k, 1.1, 1.1)} size={[1.1, 1.1, 0.82]} mark className="sx-sbx" />
            <Box at={slot(k, 1.1, 1.1)} size={[1.1, 1.1, 0.82]} mark className={`sx-sbx sx-lit k-l${i}`} />
          </g>
        </g>
      ))}
      <Name k={2.9} dy={50}>clones</Name>
    </Scene>
  );
}

/** archive: a stopped sandbox's disk moves to cold storage, and comes back on start. */
function Archive() {
  const D = 11;
  const css =
    kf('archive', 'a-disk', D, [[0, tr([0, 0, 0])], [14, tr([0, 0, 0])], [30, tr([3.6, -3.6, 0])], [58, tr([3.6, -3.6, 0])], [74, tr([0, 0, 0])], [100, tr([0, 0, 0])]]) +
    kf('archive', 'a-lit', D, shown(80, 98)) +
    stateCss('archive', 'a-st', D, [[0, 14], [14, 30], [30, 58], [58, 74], [74, 80], [80, 98]]);
  return (
    <Scene id="archive" css={css} title="Archive a sandbox" desc="A stopped sandbox's disk moves to cold storage; start brings it back, then the sandbox starts.">
      <Shadow at={[-1.8 - 0.8, 1.8 - 0.8]} size={[1.6, 1.6]} />
      <Box at={slot(-1.8, 1.6, 1.6, 0.26)} size={[1.6, 1.6, 1.0]} className="sx-ghost" />
      <Box at={slot(-1.8, 1.6, 1.6, 0.26)} size={[1.6, 1.6, 1.0]} mark className="sx-sbx sx-lit a-lit" />
      <Box at={slot(1.8, 2.1, 2.1, -0.34)} size={[2.1, 2.1, 0.32]} className="sx-cold" />
      <g className="a-disk">
        <Slab at={slot(-1.8, 1.6, 1.6, 0)} size={[1.6, 1.6]} className="sx-disk" />
      </g>
      <Track a={-0.7} b={0.8} />
      <Name k={1.8} dy={62}>cold storage</Name>
      <States k={-1.8} cls="a-st" rest={2} states={[{ name: 'stopped' }, { name: 'archiving' }, { name: 'archived' }, { name: 'unarchiving' }, { name: 'starting' }, { name: 'running', run: true }]} />
    </Scene>
  );
}

/** wake: a call with resume=true reaches a stopped sandbox, which starts, then answers. */
function Wake() {
  const D = 8;
  const css =
    kf('wake', 'w-req', D, [[0, `opacity:0;${tr([0, 0, 0])}`], [4, `opacity:1;${tr([0, 0, 0])}`], [24, `opacity:1;${tr([4.4, -4.4, 0])}`], [27, `opacity:0;${tr([4.4, -4.4, 0])}`], [100, 'opacity:0']], 'linear') +
    kf('wake', 'w-res', D, [[0, 'opacity:0'], [52, `opacity:0;${tr([0, 0, 0])}`], [55, `opacity:1;${tr([0, 0, 0])}`], [74, `opacity:1;${tr([-4.4, 4.4, 0])}`], [77, `opacity:0;${tr([-4.4, 4.4, 0])}`], [100, 'opacity:0']], 'linear') +
    kf('wake', 'w-lit', D, shown(48, 94)) +
    kf('wake', 'w-ok', D, shown(76, 94)) +
    stateCss('wake', 'w-st', D, [[0, 28], [28, 48], [48, 94]]);
  return (
    <Scene id="wake" css={css} title="Resume on a call" desc="A call with resume=true reaches a stopped sandbox. The sandbox starts, then runs the call and answers.">
      <Box at={slot(-2.6, 1.3, 1.3)} size={[1.3, 1.3, 0.5]} className="sx-sbx" />
      <Name k={-2.6} dy={44}>your call</Name>
      <g className="w-ok" opacity={0}>
        <Label at={[-2.6, 2.6, 0]} dy={62} className="sx-name">answered</Label>
      </g>
      <Track a={-1.8} b={1.0} />
      <g className="w-req" opacity={0}>
        <Token k={-2.4} z={0.1} cls="" />
      </g>
      <g className="w-res" opacity={0}>
        <Token k={2.0} z={0.1} cls="" accent />
      </g>
      <Shadow at={[2.2 - 0.8, -2.2 - 0.8]} size={[1.6, 1.6]} />
      <Box at={slot(2.2)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx" />
      <Box at={slot(2.2)} size={[1.6, 1.6, 1.2]} mark className="sx-sbx sx-lit w-lit" />
      <States k={2.2} cls="w-st" rest={2} states={[{ name: 'stopped' }, { name: 'starting' }, { name: 'running', run: true }]} />
    </Scene>
  );
}

/** volume: one shared volume mounts into two sandboxes. */
function Volume() {
  const D = 8;
  const ks = [-2.7, 2.7];
  const link = (i: number) => kf('volume', `v-link${i}`, D, [[0, 'stroke-dashoffset:90'], [10 + i * 16, 'stroke-dashoffset:90'], [26 + i * 16, 'stroke-dashoffset:0'], [94, 'stroke-dashoffset:0'], [100, 'stroke-dashoffset:90']], 'ease-out');
  const css =
    link(0) + link(1) +
    [0, 1].map((i) => kf('volume', `v-lit${i}`, D, shown(26 + i * 16, 94))).join('') +
    [0, 1].map((i) => stateCss('volume', `v-st${i}`, D, [[0, 26 + i * 16], [26 + i * 16, 94]])).join('');
  return (
    <Scene id="volume" css={css} title="Share a volume" desc="One shared volume mounts into two sandboxes at the same time.">
      {ks.map((k, i) => {
        const [x1, y1] = iso([k + (k < 0 ? 0.9 : -0.9), -k - (k < 0 ? 0.9 : -0.9), 0.1]);
        const [x2, y2] = iso([k < 0 ? -1.25 : 1.25, k < 0 ? 1.25 : -1.25, 0.1]);
        return <line key={k} className={`sx-link v-link${i}`} x1={x1} y1={y1} x2={x2} y2={y2} strokeDasharray="90" strokeDashoffset={0} />;
      })}
      <Shadow at={[-1.2, -1.2]} size={[2.4, 2.4]} />
      <Slab at={[-1.2, -1.2, 0]} size={[2.4, 2.4]} className="sx-disk" rules={4} />
      <Label at={[0, 0, 0]} dy={58} className="sx-name">shared volume</Label>
      {ks.map((k, i) => (
        <g key={k}>
          <Shadow at={[k - 0.7, -k - 0.7]} size={[1.4, 1.4]} />
          <Box at={slot(k, 1.4, 1.4)} size={[1.4, 1.4, 1.05]} mark className="sx-sbx" />
          <Box at={slot(k, 1.4, 1.4)} size={[1.4, 1.4, 1.05]} mark className={`sx-sbx sx-lit v-lit${i}`} />
          <States k={k} cls={`v-st${i}`} rest={1} states={[{ name: 'pending' }, { name: 'mounted', run: true }]} />
        </g>
      ))}
    </Scene>
  );
}

/** isolate: each sandbox is its own microVM, with its own kernel; a call from one stops at its own wall. */
function Isolate() {
  const D = 7;
  const ks = [-2.6, 0, 2.6];
  const css =
    kf('isolate', 'i-probe', D, [[0, `opacity:0;${tr([0, 0, 0])}`], [20, `opacity:0;${tr([0, 0, 0])}`], [24, `opacity:1;${tr([0, 0, 0])}`], [44, `opacity:1;${tr([0.95, -0.95, 0])}`], [50, `opacity:0;${tr([0.95, -0.95, 0])}`], [100, 'opacity:0']]) +
    kf('isolate', 'i-wall', D, [[0, 'opacity:.45'], [42, 'opacity:.45'], [46, 'opacity:1'], [60, 'opacity:1'], [70, 'opacity:.45'], [100, 'opacity:.45']]);
  return (
    <Scene id="isolate" css={css} title="One microVM per sandbox" desc="Each sandbox runs in its own microVM with its own kernel; a call from one sandbox stops at its own wall.">
      {ks.map((k) => (
        <g key={k}>
          <g className={k === -2.6 ? 'i-wall' : undefined} opacity={k === -2.6 ? 0.45 : 0.45}>
            <Box at={slot(k, 2.1, 2.1, 0)} size={[2.1, 2.1, 1.5]} className="sx-ghost" />
          </g>
          <Box at={slot(k, 1.2, 1.2, 0)} size={[1.2, 1.2, 0.9]} mark className="sx-sbx sx-lit" />
          <Label at={[k, -k, 0]} dy={64} className="sx-name">own kernel</Label>
        </g>
      ))}
      <g className="i-probe" opacity={0}>
        <Token k={-2.6 + 0.5} z={0.45} cls="" />
      </g>
    </Scene>
  );
}

// ── the frame ────────────────────────────────────────────────────────────────────────────────────────────────────
function Scene({ id, css, title, desc, children }: { id: SceneName; css: string; title: string; desc: string; children: React.ReactNode }) {
  return (
    <svg className={`sx-svg`} viewBox="-290 -118 580 214" role="img" aria-labelledby={`sx-${id}-t sx-${id}-d`}>
      <title id={`sx-${id}-t`}>{title}</title>
      <desc id={`sx-${id}-d`}>{desc}</desc>
      <style>{css}</style>
      {children}
    </svg>
  );
}

const RENDER: Record<SceneName, () => React.JSX.Element> = {
  create: Create,
  stop: Stop,
  fork: Fork,
  clone: Clone,
  archive: Archive,
  wake: Wake,
  volume: Volume,
  isolate: Isolate,
};

/**
 * One scene. `mode`: `play` loops it (docs), `hover` holds the rest frame until a `.sx-hover` ancestor is hovered
 * (blog cards), `still` never moves. Reduced motion always shows the rest frame (sandbox-motion.css).
 */
export function SandboxMotion({ scene, mode = 'play', caption }: { scene: SceneName; mode?: 'play' | 'hover' | 'still'; caption?: string }) {
  const Render = RENDER[scene];
  if (!Render) return null;
  const cls = `sx sx-${scene}${mode === 'play' ? ' sx-play' : ''}`;
  if (!caption) return <div className={cls}><Render /></div>;
  return (
    <figure className={`sx-figure`}>
      <div className={cls}><Render /></div>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}
