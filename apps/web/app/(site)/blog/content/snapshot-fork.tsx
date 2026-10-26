// Snapshot & fork. Sources: docs/snapshots.md (snapshot, restore, clone, fork,
// backup, scrub flags, what survives what, volumes interplay);
// docs/stateful-fork-snapshots.md (memory-warm starts via stateful templates;
// fork is disk-only); docs/LIMITATIONS.md (what a snapshot preserves).

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function FanOut() {
  const kids = Array.from({ length: 7 }, (_, i) => i);
  return (
    <svg viewBox="0 0 680 190" role="img" aria-label="One prepared sandbox snapshotted once and cloned many times">
      <rect x={10} y={66} width={160} height={54} fill="none" stroke={LINE} />
      <text x={22} y={89} {...TB}>prepared sandbox</text>
      <text x={22} y={107} {...T}>deps, data, config</text>
      <line x1={170} y1={93} x2={240} y2={93} stroke="#8b7bff" />
      <rect x={240} y={66} width={150} height={54} fill="none" stroke="#8b7bff" />
      <text x={252} y={89} {...TB}>snapshot</text>
      <text x={252} y={107} {...T}>scrubbed disk</text>
      {kids.map((i) => {
        const y = 8 + i * 25;
        return (
          <g key={i}>
            <path d={`M390 93 C 440 93, 440 ${y + 9}, 480 ${y + 9}`} fill="none" stroke={LINE} />
            <rect x={480} y={y} width={190} height={18} fill="none" stroke={i === 6 ? '#5e5e64' : '#8b7bff'} />
            <text x={490} y={y + 13} {...T}>{i === 6 ? '… clone N' : `clone ${i + 1} · own kernel`}</text>
          </g>
        );
      })}
    </svg>
  );
}

export default function SnapshotFork() {
  return (
    <>
      <p>
        A snapshot is a full copy of a sandbox’s disk at one instant, page cache synced first so nothing just written is lost. It is the
        building block for four operations: <strong>restore</strong> to undo, <strong>clone</strong> to duplicate, <strong>fork</strong> to
        branch a live sandbox, and <strong>backup</strong> to recover from a lost host.
      </p>
      <Short items={[
        'Snapshot once, then clone the same starting point as many times as you have work.',
        'Scrub flags remove keys and temp files before the copy is made, or the snapshot fails.',
        'Snapshots hold the disk; for a start with processes already running, use a stateful template.',
      ]} />

      <H2 id="ops">Four operations</H2>
      <div className="tbl"><table>
        <thead><tr><th>Operation</th><th>You get</th><th>Use it to</th></tr></thead>
        <tbody>
          <tr><td>snapshot → restore</td><td>the same sandbox, rolled back</td><td>undo</td></tr>
          <tr><td>clone</td><td>a new sandbox from a snapshot</td><td>duplicate a prepared machine</td></tr>
          <tr><td>fork</td><td>a new sandbox beside the running parent</td><td>branch in one call</td></tr>
          <tr><td>backup</td><td>the same sandbox on a fresh host</td><td>recover from host loss</td></tr>
        </tbody>
      </table></div>
      <p>
        Fork is snapshot and clone in one call; the parent keeps running. Backups run every 60 minutes, off-host. Every completed snapshot is
        recorded with an Ed25519-signed manifest.
      </p>

      <H2 id="scrub">Scrub before you share</H2>
      <p>
        The usual reason to snapshot is to hand a prepared machine to many agents, and the usual mistake is handing them a credential too.{' '}
        <code>scrub_env</code> removes named variables, <code>clear_ssh_keys</code> deletes private keys and empties{' '}
        <code>authorized_keys</code>, and <code>clear_tmp</code> empties the temp directories. A snapshot fails rather than capture a secret it
        could not remove. Scrubbing changes the running sandbox too, so take it when you are done preparing.
      </p>
      <Code label="Terminal" lang="bash">{`
pt api POST /v1/sandboxes/$SBX/snapshot \\
  -d '{"scrub_env": ["OPENAI_API_KEY"], "clear_ssh_keys": true, "clear_tmp": true}'
`}</Code>

      <H2 id="fanout">One state into many agents</H2>
      <p>
        Prepare one sandbox until it is exactly what every agent should start from, scrub it, snapshot it once, then clone it per task. Each
        clone is a full, isolated machine with its own kernel; a run that corrupts its machine affects nothing else, and a rerun is one more
        clone.
      </p>
      <Fig caption="FIG. 1 — Prepare once, seal once, clone per task.">
        <FanOut />
      </Fig>
      <Code label="TypeScript" lang="ts">{`
const snap = await prepared.snapshot();
const agents = await Promise.all(tasks.map(() => prepared.clone({ snapshotId: snap.id })));
`}</Code>
      <p>
        Each clone reserves the parent’s full CPU, memory and disk, so how far you fan out is a question of how much compute you ask for. For
        undo, snapshot before a risky step and restore if its checks fail.
      </p>

      <H2 id="survives">What survives what</H2>
      <p>
        Only stopping keeps running state: <code>stop</code> and <code>start</code> keep memory and processes where possible. Restore, clone,
        fork and backup start from the disk alone, so processes restart and <code>/tmp</code> is gone. When the starting point must include a
        running language server or a loaded model, build a <strong>stateful template</strong>: its snapshot includes memory, and every sandbox
        resumes with processes mid-flight.
      </p>
      <Call title="Snapshots and volumes">
        A snapshot covers the sandbox’s own disk, not its mounted volumes, which keep their own history. Clone and fork refuse with{' '}
        <code>volume_busy</code> while the source has volumes mounted: detach, branch, then attach to the children.
      </Call>
    </>
  );
}
