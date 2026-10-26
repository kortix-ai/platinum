// Volumes under the hood. Sources (origin/main): docs/internal/volume-fanout-plan.md;
// hosts/host-agent/internal/vold/commit.go (freeze, epoch switch, thaw, upload,
// head CAS); apps/api/src/vol/driveSync.ts, driveLog.ts; hosts/host-agent/cmd/
// host-agent/vol_sync.go; apps/api/src/config.ts (node share, chunked, prewarm:
// flags, default off). Measured on production 2026-10-22 (voltest/results.md).

import { Call, Code, Fig, H2, LINE, Short, T, TB } from './prose';

function Layers() {
  const row = (y: number, label: string, sub: string, stroke = LINE) => (
    <g>
      <rect x={10} y={y} width={660} height={44} fill="none" stroke={stroke} />
      <text x={24} y={y + 19} {...TB}>{label}</text>
      <text x={24} y={y + 35} {...T}>{sub}</text>
    </g>
  );
  return (
    <svg viewBox="0 0 680 276" role="img" aria-label="The layers under one volume mount">
      {row(6, 'guest · ext4 at /data', 'an ordinary filesystem inside the sandbox', '#3d6bff')}
      {row(60, 'disk hot-plugged per mount', 'virtio-blk; the guest mounts it by serial')}
      {row(114, 'private copy-on-write overlay', 'this mount’s writes only')}
      {row(168, 'base image · 1 MiB content-addressed blocks', 'one block cache per host, shared by every mount on it')}
      {row(222, 'object storage · source of truth', 'blocks, commit images, indexes', '#5e5e64')}
    </svg>
  );
}

export default function VolumesUnderTheHood() {
  return (
    <>
      <p>
        The obvious way to share files between machines is a network filesystem. We tried it, through virtio-fs, and it fought the things
        Platinum is built on: pause, resume, memory snapshots and moving a sandbox between hosts. So a volume is built the other way round.
        Every mount is a private local disk, and the sharing happens below it: in content-addressed storage, in commits, in one merge per
        volume, and in a change log that carries closed files between mounts.
      </p>
      <Short items={[
        'Mounting never copies a volume: blocks are fetched as they are touched, from a cache shared on the host.',
        'Commits pause the guest only for an epoch switch; the upload runs behind it.',
        'One ordered history per volume, a fast change log for closed files, and a sync that guarantees convergence.',
      ]} />

      <H2 id="disk">Every mount is its own disk</H2>
      <p>
        When a sandbox mounts a volume, its host builds a private copy-on-write overlay over the volume’s base image and hot-plugs it as a
        disk. The base image is made of 1 MiB blocks addressed by content, and a host keeps one block cache for every mount on it, so the
        tenth sandbox on a host reads what the first already fetched. Object storage is the source of truth: no host and no sandbox owns a
        volume.
      </p>
      <Fig caption="FIG. 1 — From the guest’s filesystem down to object storage. Only the overlay is private to a mount.">
        <Layers />
      </Fig>
      <p>
        That is why there is no ceiling on how many sandboxes mount one volume. The limits are per host (1,024 block devices) and per
        sandbox (8 private mounts).
      </p>

      <H2 id="commit">How a write becomes a version</H2>
      <p>
        A commit freezes the guest filesystem, switches the overlay to a new epoch, thaws the guest, then uploads the closed epoch’s dirty
        blocks and swaps the volume’s head with a compare-and-swap. The guest pauses for the switch, not the upload. A commit based on head
        that covers the whole volume simply becomes the new head; anything else becomes a merge job. Merges run one batch at a time per
        volume, so history stays a single ordered line however many sandboxes write.
      </p>

      <H2 id="fanout">How changes reach everyone</H2>
      <p>On an always-in-sync volume, two lanes carry a change to the other mounts:</p>
      <ul>
        <li>
          <strong>The change log</strong> is fast and advisory. Once a commit is durable, its host appends one entry per file it created,
          replaced, moved or deleted; files up to 64 KiB ride inside the entry, while the blocks are still uploading.
        </li>
        <li>
          <strong>The sync</strong> guarantees convergence. When head moves, every mount behind it commits, diffs against head and writes the
          changes into the running filesystem file by file, with atomic replaces. Nothing is unmounted, so open files never block it.
        </li>
      </ul>
      <p>
        If two writers race on a path in the log, the entry is marked contested and the merge decides. A mount that misses an entry still
        converges at its next sync, and a reconcile pass runs every minute as the backstop.
      </p>
      <Call title="Measured on production, 2026-10-22">
        One writer to one reader: <strong>1.40 s</strong> median. 9 writers on the whole volume: all arrived, median 11.6 s. 34 writers:
        all 34 arrived, the first 21 within 15.5–23.5 s. Zero writes lost in any round.
      </Call>
      <p>
        Many writers on the whole volume queue behind one merge, so latency grows with writers; correctness does not. Give each writer its own{' '}
        <code>subdir</code> and the change log keeps it close to the one-writer number:
      </p>
      <Code label="Parent and children" lang="bash">{`
pt sandbox create -t worker -v data:/out:subdir=/runs/17   # each child, its own folder
pt sandbox create -t lead   -v data:/data                  # the parent reads everything
`}</Code>

      <H2 id="next">Behind a flag</H2>
      <p>
        Already in the code and off by default: <strong>node share</strong> (one replica per compute node, served to every sandbox on it),
        a regional block cache with cache prewarming, and a <strong>chunked format</strong> that deduplicates commits across volumes.{' '}
        <code>pt vol limits</code> shows <code>node_share</code> for your organization.
      </p>
    </>
  );
}
