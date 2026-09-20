# JuiceFS metadata restore — executed rehearsal

A real dump of the **live** Development JuiceFS metadata was taken, published to
object storage, downloaded back, loaded into a **separate, isolated** PostgreSQL
database, and mounted read-only against the real object bucket. Files read out of
the restored filesystem were compared byte-for-byte against the live mount.

Run on **2026-09-18**, on `allen-metal` (Scaleway EM-B130E-NVMe, Ubuntu, JuiceFS
CE 1.4.1 — the exact pinned client version).

Full commands and unedited output: [`transcript.md`](transcript.md).
Procedure this rehearses: [`docs/internal/juicefs-metadata-restore.md`](../../docs/internal/juicefs-metadata-restore.md).

## Proven

| # | Claim | Evidence |
| --- | --- | --- |
| 1 | The backup script runs against the live filesystem and publishes a verified dump | 4 successful runs, 4.4 s each, incl. upload + read-back |
| 2 | The published object is intact — the SHA-256 sidecar matches after a round trip through S3 | `SHA-256 MATCH`, `gzip integrity OK` |
| 3 | Retention deletes surplus dumps and only surplus dumps | `retention removed 2 dump(s) older than 7 days, keeping at least 2` |
| 4 | `juicefs load` reconstructs the filesystem into an empty, isolated database | `load metadata from "restore.dump.json.gz" succeed` |
| 5 | The restored filesystem's identity matches the live one | `UUID: 846d38da-b680-47d6-a8b8-09dd83d4ecaa`, `Name: platinum-dev-juicefs` |
| 6 | The restored metadata is structurally identical to the dump | 469 paths, `identical path->(type,size) maps: True`, 0 missing / 0 extra / 0 differing |
| 7 | The restored filesystem **mounts** and enumerates the same tree as the live one | restored 348 files / 126 dirs; live 348 files / 126 dirs |
| 8 | It **reads real tenant data** back out of object storage, byte-identically | 5 of 5 tenant files `MATCH` by SHA-256, incl. an 8 MiB and a 4 MiB file |
| 9 | Every block the restored metadata references exists in the bucket | `juicefs fsck`: `Found 5319 blocks (25425489 bytes)`, `Used by 409 slices`, no missing-object lines |
| 10 | **`juicefs load` regresses the slice counter** — the documented hazard, with numbers | dumped `NextChunk:98305` → loaded `NextChunk:98042`; `NextInode` 80898 → 78871 |
| 11 | The control-plane freshness check reports correctly against the real listing | healthy at +1 min and +25 h, `stale` at +27 h, `missing` on an empty prefix |
| 12 | The exercise left production untouched | live mount still `fuse.juicefs` at `/var/lib/platinum/juicefs/dev`, `platinum-juicefs-mount` + `platinum-host-agent` still `active`, restore DB and role dropped, all 8 verify objects deleted |

## Not proven

| Step | Why | What it would take |
| --- | --- | --- |
| Restore onto a **freshly provisioned Scaleway managed PostgreSQL** | The isolated target was a local PostgreSQL 18 on the compute host. That is the correct choice for a rehearsal — no host can ever mount it by accident — but it does not measure the provisioning time that dominates the real RTO, nor the `sslmode=verify-full` identity path. | A Scaleway RDB instance and ~30–60 min. |
| Counter-advance mitigation (§6 of the runbook) | The restored filesystem was mounted `--read-only` throughout, deliberately: writing to it is precisely the operation the hazard makes dangerous, and the only place to do it safely is a filesystem whose bucket is also disposable. The regression itself is proven (row 10); the **fix** is written down but not executed. | A throwaway filesystem with its own object prefix. |
| Fleet cut-over and fingerprint re-establishment (§7 step 7, §8) | Repointing `/etc/platinum/juicefs.env` on every host would take the live filesystem down. | A maintenance window, or a second filesystem. |
| Scaleway RDB automated backup / PITR | No Scaleway API credentials were used, and nothing in the repo configures or checks it. | Console or API access. Tracked as §9 of the runbook. |
| Behaviour at scale | This filesystem is 469 inodes / 25 MB. Load time and dump time here say nothing about a filesystem three orders of magnitude larger, and the ~1 M-inode cliff where JuiceFS silently stops its own automatic backup is far away. | A loaded filesystem. |

## Re-running it

`transcript.md` is a literal sequence of `ssh allen-metal sudo bash` blocks. It
creates `/root/pt-meta-backup-verify/`, a `juicefs_restore_test` database and a
`platinum-dev-juicefs-meta-backups-verify/` object prefix, and removes all three
at the end. It never writes to the live metadata engine and never writes to the
live object-data prefix.
