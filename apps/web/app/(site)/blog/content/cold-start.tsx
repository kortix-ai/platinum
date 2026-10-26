// How a sandbox starts. Sources: apps/api/src/seedBaker.ts (no pools:
// nothing idles, zero pre-booted spares — hard product rule 2026-06-10, commit
// 7440d2d1c; templates baked into snapshot files on every ready host; spawns
// CoW-fork the snapshot on demand, create→running ~0.4 s, fully-ready runtime
// ~0.9 s), apps/api/src/restoreColdFallback.ts (one cold boot when a restore
// fails), docs/stateful-fork-snapshots.md (stateful templates; /fork is
// disk-only and cold-boots). docs/FEATURES.md and LIMITATIONS.md still
// describe the deleted warm pool: do not source pool claims from them.

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function PathDiagram() {
  const step = (x: number, y: number, w: number, label: string, sub: string, hot = false) => (
    <g>
      <rect x={x} y={y} width={w} height={48} fill="none" stroke={hot ? '#8b7bff' : LINE} />
      <text x={x + 10} y={y + 21} {...TB}>{label}</text>
      <text x={x + 10} y={y + 37} {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 186" role="img" aria-label="Two ways a create starts a sandbox: restore a baked snapshot, or boot">
      {step(0, 24, 160, 'baked snapshot?', 'stateful template')}
      <text x={172} y={44} {...T}>yes · restore</text>
      <line x1={160} y1={48} x2={260} y2={48} stroke="#8b7bff" />
      {step(260, 24, 190, 'CoW-fork the image', 'memory + disk, on demand', true)}
      <line x1={450} y1={48} x2={480} y2={48} stroke="#8b7bff" />
      {step(480, 24, 190, 'running', 'processes already up', true)}
      <line x1={80} y1={72} x2={80} y2={118} stroke={LINE} />
      <text x={89} y={100} {...T}>no · boot</text>
      {step(0, 118, 140, 'reflink rootfs', 'no bytes copied')}
      {step(155, 118, 120, 'network', 'TAP device')}
      {step(290, 118, 165, 'Cloud Hypervisor', 'own kernel boots')}
      {step(470, 118, 200, 'agent answers', 'over vsock · running')}
    </svg>
  );
}

export default function ColdStart() {
  return (
    <>
      <p>
        Every sandbox is a full computer with its own kernel, run by Cloud Hypervisor: a stronger boundary than a container, which shares
        the host’s kernel. We start each one on demand. There is no pool of idle machines waiting for you: nothing is booted ahead of time,
        and nothing idles on your bill or ours.
      </p>
      <Short items={[
        'No warm pools: every sandbox starts when you ask for it.',
        'A stateful template restores from a snapshot baked on every host, about 0.4 s to running.',
        'Anything else boots for real, from a copy-on-write clone of the template’s disk.',
      ]} />

      <H2 id="bake">Bake once, restore on demand</H2>
      <p>
        A <strong>stateful</strong> template is baked once: a short-lived builder VM boots, waits for your readiness check, and the host
        snapshots the running VM, memory included, then deletes the builder. The snapshot is a file, kept on every ready host.
      </p>
      <p>
        A create from that template copy-on-write forks the snapshot. The sandbox comes up mid-flight, with your dev server or language
        server already running: about 0.4 s from create to running, and about 0.9 s to a fully ready runtime.
      </p>
      <Fig caption="FIG. 1 — A create restores a baked snapshot when the template has one, and boots a kernel when it does not. Neither waits on an idle machine.">
        <PathDiagram />
      </Fig>

      <H2 id="boot">The boot path</H2>
      <p>
        Without a baked snapshot, the host clones the template’s root filesystem with a copy-on-write reflink (no bytes copied), sets up a
        network interface, starts Cloud Hypervisor and waits for the in-VM agent to answer over vsock. Environment variables are written in
        before boot, so the first process sees them.
      </p>
      <p>
        The boot path is also the safety net. If a snapshot restore fails, the same sandbox gets one cold boot on the same host instead of a
        failed start.
      </p>
      <Code label="Terminal" lang="bash">{`
SBX=$(pt sandbox create -t pt-base -q)
pt sandbox exec $SBX 'python3 -c "print(2+2)"'
`}</Code>

      <H2 id="why">Why no pool</H2>
      <p>
        A pool of pre-booted machines makes one number fast and everything else worse: idle VMs cost memory on every host, a burst drains them
        and falls off a cliff, and someone pays for machines nobody is using. Snapshots are files. They cost disk, not RAM, and a host can fork
        the same one as many times as it has room for.
      </p>
      <Call title="After the first start">
        A sandbox rarely starts from scratch twice. <code>stop</code> keeps its state so <code>start</code> picks up where it left off,
        and <code>auto_stop_minutes</code> stops idle boxes for you.
      </Call>
    </>
  );
}
