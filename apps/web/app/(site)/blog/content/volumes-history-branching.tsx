// Volumes: history, tags, restore and branching. Sources (origin/main): docs/volumes.md
// (history retention, tag, restore, fork, `at` reads, limits). Measured on production
// 2026-10-22: pt vol log, tag → delete → restore, fork in 1.3 s for 199 files, a fork
// keeps its source's sync mode.

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Branches() {
  const xs = [40, 130, 220, 310, 400, 490];
  return (
    <svg viewBox="0 0 680 170" role="img" aria-label="A volume's history with a tag, a restore and a fork">
      <line x1={40} y1={60} x2={600} y2={60} stroke={LINE} />
      {xs.map((x, i) => (
        <g key={x}>
          <rect x={x - 7} y={53} width={14} height={14} fill={i === 3 ? '#3d6bff' : '#0d0d10'} stroke={i === 3 ? '#3d6bff' : '#86868d'} />
          <text x={x} y={40} textAnchor="middle" {...T}>c{40 + i}</text>
        </g>
      ))}
      <text x={310} y={92} textAnchor="middle" {...TB}>tag: before-migration</text>
      <text x={520} y={92} {...T}>restore → c46 = c43</text>
      <path d="M310 67 V128 H460" fill="none" stroke="#3d6bff" />
      <rect x={460} y={118} width={150} height={22} fill="none" stroke="#3d6bff" />
      <text x={472} y={133} {...TB}>fork: data-exp</text>
    </svg>
  );
}

export default function VolumesHistoryBranching() {
  return (
    <>
      <p>
        Every commit to a volume, from any mount, the file API or a merge, is a complete version of the whole volume. That gives agents what a
        plain disk never does: a way back, and a way sideways. Read the past, pin it with a tag, make it current with a restore, or branch it
        into a new volume with a fork.
      </p>
      <Short items={[
        'Every read can take at: a commit id or a tag. No restore needed to look back.',
        'Restore adds a new commit; nothing is rewritten, so you can restore the restore.',
        'Fork makes a new, independent volume from any version: 1.3 s for 199 files on production.',
      ]} />
      <Fig caption="FIG. 1 — One ordered line of commits. A tag pins c43, a restore makes it current again, and a fork branches from it.">
        <Branches />
      </Fig>

      <H2 id="history">History and tags</H2>
      <p>
        History keeps the newest 50 commits and the last 7 days, thinned to one per 10 minutes once older than an hour. A tag pins a commit
        for as long as the tag exists, up to 100 per volume. Read any file as it was with <code>at</code>, without changing anything:
      </p>
      <Code label="TypeScript" lang="ts">{`
await vol.files.readText("/report.md", { at: "before-migration" });
await vol.files.list("/", { recursive: true, at: "vc_01M5GHP34F…" });
`}</Code>

      <H2 id="restore">Restore</H2>
      <p>
        Restore adds a commit whose contents match the version you name; the version you replaced stays in history. Mounts pick it up like any
        other change. On production we tagged head, deleted a folder through the file API, restored the tag, and all nine files were back.
      </p>
      <Code label="Terminal" lang="bash">{`
pt vol tag data before-cleanup
pt vol restore data before-cleanup
`}</Code>

      <H2 id="fork">Fork is branching</H2>
      <p>
        A fork is a new, writable volume from any commit, made by sharing the source’s blocks, so its cost does not grow with the volume’s
        size. It keeps the source’s sync mode and has its own history from there. There is no automatic merge between volumes: copy back the
        files you want.
      </p>
      <Code label="Terminal" lang="bash">{`
pt vol fork data data-exp --at before-migration
pt sandbox create -t my-template -v data-exp:/data
`}</Code>

      <H2 id="swarms">Patterns for agent swarms</H2>
      <ul>
        <li><strong>Checkpoint before anything risky.</strong> Tag head before a long autonomous run; restore if it goes wrong.</li>
        <li><strong>One branch per experiment.</strong> Fork a prepared dataset once per variant and give each fork its own fleet.</li>
        <li><strong>Reproducible evaluations.</strong> A commit-and-pull volume, a tag every run starts from, mounted read-only.</li>
      </ul>
      <Call title="Limits">
        Stored data per volume, history and tags included, is capped at four times its size, so heavy churn thins history sooner. Deleting a
        volume deletes its history.
      </Call>
    </>
  );
}
