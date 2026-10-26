// Volumes, explained: the user's view. Sources (origin/main): docs/volumes.md
// (create, mount, files API, limits); apps/api/src/vol/service.ts parseSyncMode
// (new volumes default to drive); apps/api/src/api/volumes.ts (sync_mode on
// create and PATCH). Measured on production 2026-10-22 (voltest/results.md).

import { Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Overview() {
  const box = (x: number, y: number, w: number, label: string, sub: string, stroke = LINE) => (
    <g>
      <rect x={x} y={y} width={w} height={54} fill="none" stroke={stroke} />
      <text x={x + 12} y={y + 23} {...TB}>{label}</text>
      <text x={x + 12} y={y + 41} {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 196" role="img" aria-label="One volume mounted three ways and reached without a sandbox">
      {box(250, 10, 180, 'volume “data”', 'files · every version', '#3d6bff')}
      {[89, 259, 429, 595].map((x) => <line key={x} x1={340} y1={64} x2={x} y2={130} stroke={LINE} />)}
      {box(14, 130, 150, 'sandbox A', '/data · read/write')}
      {box(184, 130, 150, 'sandbox B', '/home · one subdir')}
      {box(354, 130, 150, 'sandbox C', '/models · read-only')}
      {box(524, 130, 142, 'file API · CLI', 'no sandbox', '#5e5e64')}
    </svg>
  );
}

export default function Volumes() {
  return (
    <>
      <p>
        A sandbox is sealed: its own computer, its own disk. A <strong>volume</strong> is the disk that outlives it. It is named,
        persistent and stored apart from any sandbox; any sandbox in your organization can mount it, you can read and write it with no
        sandbox running, and every change is kept as a version.
      </p>
      <Short items={[
        'Mount one volume into any number of sandboxes; inside, it is a normal local ext4 disk.',
        'Two sync modes: always in sync (the default) or commit and pull. Fork any version to branch.',
        'Read and write files through the API or CLI without starting a sandbox.',
      ]} />

      <H2 id="mount">Create it, mount it</H2>
      <p>
        A mount can be the whole volume, one directory of it (<code>subdir</code>), or read-only. Mounts are ready before your code
        starts, and the same volume can be mounted by many sandboxes at once.
      </p>
      <Code label="Terminal" lang="bash">{`
pt vol create data
pt sandbox create -t my-template \\
  -v data:/data \\
  -v users:/home/app:subdir=/users/42 \\
  -v models:/models:ro
`}</Code>
      <Fig caption="FIG. 1 — One volume, mounted three ways, and reached directly with no sandbox at all.">
        <Overview />
      </Fig>
      <p>
        Inside the sandbox a mount is <code>/dev/vdb on /data type ext4</code>: a real local filesystem, not a network share, so
        databases, compilers and package managers behave as they do on a laptop.
      </p>

      <H2 id="modes">Two ways to share</H2>
      <p>
        <strong>Always in sync</strong> is the default. Every mount sees one shared state: a file closed in one sandbox reaches the
        others on its own, and if two sandboxes change the same file at once, the newer write keeps the path and the older one is saved
        beside it as a conflict copy. <strong>Commit and pull</strong> gives each mount a private working copy instead; changes travel
        when you commit and the others pull, merged file by file.
      </p>
      <p>
        On production, a file closed in one sandbox appeared in a second in <strong>1.40 s</strong> at the median, with no command run.
        Set the mode through the API when you create a volume, or change it later:
      </p>
      <Code label="Terminal" lang="bash">{`
pt api POST /v1/volumes -d '{"name": "evals", "sync_mode": "git"}'
pt api PATCH /v1/volumes/evals -d '{"sync_mode": "drive"}'
`}</Code>
      <p>
        <a href="/blog/volumes-shared-state">Shared state</a> covers both modes in detail, and{' '}
        <a href="/blog/volumes-history-branching">history and branching</a> covers versions, tags and forks.
      </p>

      <H2 id="files">Files without a sandbox</H2>
      <p>
        The file API and <code>pt vol</code> read, write, copy, move and remove files directly. Each change is one commit that every
        mount picks up. A single upload became a commit in 1.4 s on production; directory uploads skip data the volume already holds.
      </p>
      <Code label="Terminal" lang="bash">{`
pt vol cp -r ./dataset data:/dataset
pt vol ls data:/ -r
pt vol cp -r data:/results ./results
`}</Code>

      <H2 id="limits">Limits</H2>
      <ul>
        <li>Size of one volume: 10, 50 or 100 GiB by tier; stored data including history up to four times that.</li>
        <li>Mounts per sandbox: 8 private mounts. No limit on how many sandboxes mount one volume.</li>
        <li>No locks across sandboxes: give each writer its own files or its own <code>subdir</code>.</li>
      </ul>
      <p>
        <code>pt vol limits</code> prints your organization’s values. Next:{' '}
        <a href="/blog/volumes-under-the-hood">how one volume mounts into hundreds of sandboxes</a>.
      </p>
    </>
  );
}
