// Volumes and shared state. Sources (origin/main): docs/volumes.md (git-mode commit,
// pull, busy rule, merge reasons, no locks); apps/api/src/vol/service.ts (drive is
// the default); hosts/host-agent/cmd/host-agent/vol_sync.go (drive sync);
// hosts/host-agent/internal/volimg/merge.go (keep both, newest keeps the path,
// " (conflict …)" names, MaxConflictCopies = 3); commits #1368 (SQLite sets),
// #1459 (ignored paths), #1370 (read-only views). Measured on production 2026-10-22.

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Modes() {
  const col = (x: number, title: string, lines: string[], stroke: string) => (
    <g>
      <rect x={x} y={8} width={318} height={176} fill="none" stroke={stroke} />
      <text x={x + 16} y={34} {...TB}>{title}</text>
      <line x1={x} y1={48} x2={x + 318} y2={48} stroke={LINE} />
      {lines.map((l, i) => <text key={l} x={x + 16} y={74 + i * 24} {...T}>{l}</text>)}
    </g>
  );
  return (
    <svg viewBox="0 0 680 192" role="img" aria-label="Always in sync compared with commit and pull">
      {col(10, 'always in sync · default', ['changes travel on their own', 'applied file by file, open files fine', 'same file, two writers: keep both', 'newest keeps the path', 'older beside it: (conflict …)'], '#3d6bff')}
      {col(352, 'commit and pull', ['changes travel on commit + pull', 'pull swaps the disk; refuses if busy', 'same file, two commits: later wins', 'result lists overwritten paths', 'replaced versions stay in history'], '#5e5e64')}
    </svg>
  );
}

export default function VolumesSharedState() {
  return (
    <>
      <p>
        When many agents mount one volume, two questions decide whether it is useful: when does one agent see what another wrote, and what
        happens when two change the same file? Each volume answers through its sync mode. <strong>Always in sync</strong> makes every mount
        one shared state; <strong>commit and pull</strong> gives each mount a private copy you update on purpose.
      </p>
      <Short items={[
        'Always in sync (the default): closed files reach every mount on their own, about 1.4 s for one writer.',
        'A conflict keeps both versions: the newer keeps the path, the older is saved beside it.',
        'Commit and pull: private working copies, merged per file; the later commit wins and says so.',
      ]} />
      <Fig caption="FIG. 1 — The two sync modes side by side.">
        <Modes />
      </Fig>

      <H2 id="sync">Always in sync</H2>
      <p>
        Nobody runs a command. A mount commits in the background while it has changes; once a commit is durable, the files it changed go
        into the volume’s change log, and every other mount applies them into its running filesystem, file by file, with atomic replaces.
        The unit is a closed file, so an editor’s write-then-rename arrives as one clean replace.
      </p>
      <p>
        A few paths never travel: <code>node_modules/</code>, <code>.venv/</code>, <code>venv/</code>, <code>__pycache__/</code>,{' '}
        <code>.next/</code> and whatever a <code>.ptignore</code> at the volume root lists. They are still committed and kept for the mount
        that wrote them; other sandboxes would rebuild them anyway.
      </p>

      <H2 id="conflicts">Conflicts keep both</H2>
      <p>
        When two mounts change the same file before either has seen the other’s version, the newer write keeps the path and the older one is
        written beside it with a dated name. Identical bytes are not a conflict. This listing is from production:
      </p>
      <Code label="Inside a sandbox" lang="bash">{`
$ ls /data
shared (conflict 2026-10-22 0033).txt    # the older write
shared.txt                               # the newer write
`}</Code>
      <p>
        A path keeps at most three conflict copies; further versions stay in history. A SQLite database moves with its journal and WAL as one
        set, so two writers resolve to the newest whole database, never a mix.
      </p>

      <H2 id="commit-pull">Commit and pull</H2>
      <p>
        Each mount is a private working copy. Commits still happen on their own (about every five seconds while there are changes, on{' '}
        <code>sync</code> or <code>fsync</code>, and on stop, pause or detach), so the explicit step is the pull. A pull swaps the mount to
        the latest version as a whole; it never changes under a running program, and it refuses with <code>volume_busy</code> while a
        process holds a file open there.
      </p>
      <Code label="Inside a sandbox" lang="bash">{`
pt-vol commit /data       # durable when it returns
cd / && pt-vol pull /data # switch to the latest version
`}</Code>
      <p>
        Commits merge file by file and the later commit wins each file it changed, as a whole file. On production, the second of two commits
        to the same path returned <code>overwritten: newer_remote_replaced</code>; before its pull, that sandbox had not seen the other’s
        file after 20 seconds.
      </p>

      <H2 id="choose">What is guaranteed, and which to pick</H2>
      <ul>
        <li><strong>Whole files.</strong> Two writers are never mixed inside one file.</li>
        <li><strong>Nothing silently lost.</strong> Replaced versions stay in history in both modes.</li>
        <li><strong>One ordered history</strong> per volume, and every mount converges to it.</li>
        <li><strong>No locks.</strong> Agents that must not overwrite each other should write different files or subdirs.</li>
      </ul>
      <Call title="Rule of thumb">
        Use always in sync when agents should simply see each other’s work. Use commit and pull when each agent must work against a fixed
        version until it decides to update: reproducible evaluations, migrations. Either way, one <code>subdir</code> per writer scales best.
      </Call>
    </>
  );
}
