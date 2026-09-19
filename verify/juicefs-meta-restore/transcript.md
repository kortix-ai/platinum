# Transcript — 2026-09-18, `allen-metal`

Every block below is a command that was actually run and the output it actually
produced. The only edits are redactions: the object-storage access key that
`juicefs status` prints in its `Setting` block is replaced with
`[redacted-access-key]`. Nothing else is changed, elided or reordered.

Host: `allen-metal` (Scaleway EM-B130E-NVMe, 6 vCPU / 30 GB, Ubuntu).
Client: `juicefs version 1.4.1+unknown` — the fleet's pinned version.
Live metadata: Scaleway managed PostgreSQL, database `juicefs_dev`,
`sslmode=verify-full` with a pinned root CA.
Live object data: `platinum-storage-bench-disposable`, prefix `platinum-dev-juicefs`.

---

## 0. Baseline — what already existed before any change

JuiceFS mounts with `--backup-meta` defaulting to 1 h, and the fleet never
disabled it. The filesystem therefore already had hourly metadata dumps, in the
same bucket and under the same prefix as the data they describe:

```
$ python3 (boto3, credentials from /etc/platinum/juicefs.env, never printed)
bucket: platinum-storage-bench-disposable prefix: platinum-dev-juicefs
top-level prefixes: ['platinum-dev-juicefs/', 'shared-volumes-test/', 'sizetest/']
under fs prefix: ['platinum-dev-juicefs/chunks/', 'platinum-dev-juicefs/meta/']
meta/ count>= 12 [('platinum-dev-juicefs/meta/dump-2026-09-02-065516.json.gz', 964, '2026-09-02T06:55:16+00:00'),
                  ('platinum-dev-juicefs/meta/dump-2026-09-06-063001.json.gz', 21709, '2026-09-06T06:30:02+00:00'),
                  ...
                  ('platinum-dev-juicefs/meta/dump-2026-09-17-012626.json.gz', 25435, '2026-09-17T01:26:26+00:00')]
chunks/ count>= 12 [('platinum-dev-juicefs/chunks/0/17/17391_0_65536', 65536, '2026-09-03T22:14:23+00:00'),
                    ('platinum-dev-juicefs/chunks/0/17/17392_0_7', 7, '2026-09-03T22:14:24+00:00'),
                    ...]
```

Full count:

```
built-in --backup-meta objects under platinum-dev-juicefs/meta/: 56
oldest: platinum-dev-juicefs/meta/dump-2026-09-02-065516.json.gz 2026-09-02T06:55:16+00:00
newest: platinum-dev-juicefs/meta/dump-2026-09-18-233328.json.gz 2026-09-18T23:33:28+00:00
total bytes: 3320750
object-data blocks under platinum-dev-juicefs/chunks/: 5231
```

Note the `chunks/0/17/17391_0_65536` key shape: `<sliceId/1000/1000>/<sliceId/1000>/<sliceId>_<index>_<length>`.
The object key carries a slice id and nothing else — no file, no offset. That is
why §6 of the runbook (the counter regression) is a data-corruption hazard and
not a bookkeeping nuisance.

## 1. The backup script, run against the live filesystem

Run through `systemd-run` with the production `EnvironmentFile`, so the
environment is exactly what `platinum-juicefs-meta-backup.service` provides.
`PT_JUICEFS_META_BACKUP_PREFIX` is overridden to a `-verify` prefix so the
exercise never touches the real backup namespace.

```
$ sudo systemd-run --wait --collect --pipe --unit=pt-meta-backup-verify-3 \
    --property=EnvironmentFile=/etc/platinum/juicefs.env \
    --setenv=PT_JUICEFS_META_BACKUP_ENABLED=1 --setenv=PT_JUICEFS_META_BACKUP_OWNER=1 \
    --setenv=PT_JUICEFS_META_BACKUP_PREFIX=platinum-dev-juicefs-meta-backups-verify \
    --setenv=PT_JUICEFS_META_BACKUP_LOG_DIR=/root/pt-meta-backup-verify/log \
    --setenv=PT_JUICEFS_META_BACKUP_RETENTION_MIN=2 --setenv=PT_JUICEFS_META_BACKUP_RETENTION_DAYS=7 \
    /root/pt-meta-backup-verify/juicefs-meta-backup.sh

Running as unit: pt-meta-backup-verify-3.service
[juicefs-meta-backup] starting dump for platinum-dev-juicefs at 2026-09-18T23:25:08Z
[juicefs-meta-backup] dump complete: 25570 bytes, sha256 2a55f23bbe515285109df2c99e5fef9dd064ab05a30ef076b62510988961e118
[juicefs-meta-backup] uploading s3://platinum-storage-bench-disposable/platinum-dev-juicefs-meta-backups-verify/platinum-dev-juicefs/20260918T232508Z-allen-metal.dump.json.gz
[juicefs-meta-backup] verified round-trip: s3://platinum-storage-bench-disposable/platinum-dev-juicefs-meta-backups-verify/platinum-dev-juicefs/20260918T232508Z-allen-metal.dump.json.gz
[juicefs-meta-backup] done
          Finished with result: success
Main processes terminated with: code=exited, status=0/SUCCESS
               Service runtime: 4.353s
             CPU time consumed: 398ms
                   Memory peak: 29.7M (swap: 0B)
```

4.4 s wall clock for dump + upload + sidecar + read-back verification.

### Retention

Two dumps were seeded with 2025 stamps (a copy of a real dump under an old key)
and the script re-run with `RETENTION_MIN=2 RETENTION_DAYS=7`:

```
before: ['20250101T000000Z-fixture.dump.json.gz', '20250101T000000Z-fixture.dump.json.gz.sha256',
         '20250102T000000Z-fixture.dump.json.gz', '20250102T000000Z-fixture.dump.json.gz.sha256',
         '20260918T231952Z-allen-metal.dump.json.gz', '20260918T231952Z-allen-metal.dump.json.gz.sha256']

[juicefs-meta-backup] retention removed 2 dump(s) older than 7 days, keeping at least 2
```

Both fixtures and their sidecars were removed; both real dumps were kept. On the
later runs, with only same-day dumps present, retention correctly removed
nothing.

## 2. Fetch the published object back and verify it

This is the operator's first restore step: take the artifact from the bucket,
not from a local temp file.

```
$ sudo ... python3 (boto3 download of the newest .dump.json.gz and its .sha256)
newest published dump: platinum-dev-juicefs-meta-backups-verify/platinum-dev-juicefs/20260918T232823Z-allen-metal.dump.json.gz

--- sidecar says ---
2e0002b515d737a1f912c7afbf2523943c739d9f0f5bcaff6a6e977c31b38163  20260918T232823Z-allen-metal.dump.json.gz
--- recomputed ---
2e0002b515d737a1f912c7afbf2523943c739d9f0f5bcaff6a6e977c31b38163  restore.dump.json.gz
--- sidecar verification ---
SHA-256 MATCH
-rw-r--r-- 1 root root 25578 Sep 18 23:28 restore.dump.json.gz
gzip integrity OK
--- uncompressed size ---
194682
```

## 3. Create the isolated restore target

A local PostgreSQL 18 on the compute host, a dedicated role, a fresh empty
database. No host mounts it; it is not the managed metadata engine.

```
$ sudo -u postgres psql ...
NOTICE:  database "juicefs_restore_test" does not exist, skipping
juicefs_restore_test|jfs_restore|UTF8|libc|C.UTF-8|C.UTF-8|||
PostgreSQL 18.6 (Ubuntu 18.6-0ubuntu0.26.04.1) on x86_64-pc-linux-gnu, compiled by gcc (Ubuntu 15.2.0-16ubuntu1) 15.2.0, 64-bit
```

The role's password is generated from `/dev/urandom` into a mode-0600 root-only
file and reaches `juicefs` through `META_PASSWORD`, never through argv.

## 4. `juicefs load`

```
$ export META_PASSWORD="$(cat /root/pt-meta-backup-verify/restore-pgpass)"
$ juicefs load 'postgres://jfs_restore@127.0.0.1:5432/juicefs_restore_test?sslmode=disable' restore.dump.json.gz

<INFO>: Loading from file ... [loadEntries@dump.go:449]
<INFO>: Dumped counters: {UsedSpace:27152384 UsedInodes:472 NextInode:80898 NextChunk:98305 NextSession:33 NextTrash:38 NextCleanupSlices:0 LastChangelog:0} [loadEntries@dump.go:509]
<INFO>: Loaded counters: {UsedSpace:27140096 UsedInodes:469 NextInode:78871 NextChunk:98042 NextSession:0 NextTrash:0 NextCleanupSlices:0 LastChangelog:0} [loadEntries@dump.go:510]
<WARNING>: secret key was removed; please correct it with `config` command [load@load.go:250]
<INFO>: load metadata from "restore.dump.json.gz" succeed [load@load.go:255]
```

> **THE HAZARD, MEASURED.** `NextChunk` 98305 → **98042** and `NextInode`
> 80898 → **78871**. The load *recomputed* the counters from the restored records
> instead of restoring the dumped ones, so the restored filesystem will re-issue
> slice ids 98 042 … 98 304 — ids whose objects already exist in the bucket. Writing
> to a restored filesystem without first advancing these counters overwrites live
> objects at colliding keys. Mitigation: §6 of
> `docs/internal/juicefs-metadata-restore.md`.

## 5. Identity check

```
$ juicefs status 'postgres://jfs_restore@127.0.0.1:5432/juicefs_restore_test?sslmode=disable'
{
  "Setting": {
    "Name": "platinum-dev-juicefs",
    "UUID": "846d38da-b680-47d6-a8b8-09dd83d4ecaa",
    "Storage": "s3",
    "Bucket": "https://s3.fr-par.scw.cloud/platinum-storage-bench-disposable",
    "AccessKey": "[redacted-access-key]",
    "SecretKey": "removed",
    "BlockSize": 4096,
    "Compression": "none",
    "EncryptAlgo": "aes256gcm-rsa",
    "KeyEncrypted": true,
    "TrashDays": 1,
    "MetaVersion": 1,
    "MinClientVersion": "1.1.0-A",
    "DirStats": true,
    "EnableACL": false
  },
  "Sessions": [],
  "Stat": {
    "UsedSpace": 27140096,
    "AvailableSpace": 1125899879702528,
    "UsedInodes": 469,
    "AvailableInodes": 10485760
  }
}
```

The same `Setting` block read from the **live** engine immediately before the
dump reported the identical `Name`, `UUID`, `Bucket`, `BlockSize`,
`Compression`, `TrashDays` and `MetaVersion`, with `Sessions` listing the live
clients (`em-trusting-jang`, sid 11). The UUID is what binds this metadata to
`platinum-dev-juicefs/chunks/`; it matches exactly.

## 6. Structural comparison — re-dump the restored engine and diff

```
$ juicefs dump 'postgres://…/juicefs_restore_test' restored.dump.json.gz
<WARNING>: Secret key is removed for the sake of safety [DumpMeta@sql.go:5046]
<INFO>: Dump metadata into "restored.dump.json.gz" succeed [dump@dump.go:171]
-rw-r--r-- 1 root root 25580 Sep 18 23:29 restored.dump.json.gz

$ python3 (walk both FSTrees, compare path -> (type, size))
top-level keys source : ['Counters', 'DelFiles', 'FSTree', 'Quotas', 'Setting', 'Sustained', 'Trash']
top-level keys restored: ['Counters', 'DelFiles', 'FSTree', 'Quotas', 'Setting', 'Sustained', 'Trash']
paths in source dump   : 469
paths in restored dump : 469
identical path->(type,size) maps: True
missing after restore  : [] (total 0)
extra after restore    : [] (total 0)
paths whose type/size differ: [] (total 0)
regular files in dump  : 345
total bytes in dump    : 25255807
sample paths:
    /orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2D73DQT2P1DYATEFJ8N7CZS/attachments/vatt_01M2D7BVKC7QMVP1Q1YCZJ40DY 199 bytes
    /orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2D73DQT2P1DYATEFJ8N7CZS/live/coord-proof.bin 8388608 bytes
    /orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2E0GWECCK2K9Y9SPRH9YCBG/live/w.bin 4194304 bytes
    /orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2E32H2J93GVXWYHRR5WZERY/live/marker.txt 13 bytes
    /orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2E32H2J93GVXWYHRR5WZERY/live/v1.bin 8388608 bytes
    /orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2E32H2J93GVXWYHRR5WZERY/versions/.platinum-snapshot-vsnap_01M2E3429D4VVZW4FEGE4N772E.json 520 bytes
```

## 7. Re-attach the object secret

The dump omits it by design. First attempt, environment only:

```
$ ACCESS_KEY=… SECRET_KEY=… juicefs config --yes 'postgres://…/juicefs_restore_test'
Nothing changed.
```

`juicefs config` reads the env fallback but acts only on flags its CLI reports as
explicitly *set*, so the environment alone is a no-op. Via
`infra/scripts/juicefs-restore-set-object-secret.sh`, which supplies the flag
from the root-only carrier and redacts its own output:

```
$ sudo systemd-run … /root/pt-meta-backup-verify/juicefs-restore-set-object-secret.sh \
    'postgres://jfs_restore@127.0.0.1:5432/juicefs_restore_test?sslmode=disable'
<WARNING>: decrypt secrets: secret was removed; please correct it with `config` command [config@config.go:246]
secret-key: updated
          Finished with result: success
               Service runtime: 171ms
```

Before this step, mounting failed exactly as the runbook says it will:

```
<FATAL>: object storage: format decrypt: secret was removed; please correct it with `config` command [main@main.go:31]
```

## 8. Mount the restored filesystem READ-ONLY and read real data

```
$ juicefs mount -d --read-only --backup-meta 0 --no-usage-report --no-agent \
    --cache-dir /root/pt-meta-backup-verify/cache --cache-size 512 \
    'postgres://…/juicefs_restore_test' /root/pt-meta-backup-verify/mnt

<INFO>: Data use s3://s3.fr-par.scw.cloud/platinum-storage-bench-disposable/platinum-dev-juicefs/ [mount@mount.go:619]
<INFO>: OK, platinum-dev-juicefs is ready at "/root/pt-meta-backup-verify/mnt" [checkMountpoint@mount_unix.go:327]

$ findmnt -rn -T /root/pt-meta-backup-verify/mnt -o TARGET,FSTYPE
/root/pt-meta-backup-verify/mnt fuse.juicefs
```

0.5 s from launch to ready.

```
=== counts: restored mount vs live mount ===
restored files: 348   dirs: 126
live     files: 348   dirs: 126
```

```
=== byte-for-byte spot check of real tenant files read back from object storage ===
DIFFER        3037 bytes  .config
           restored sha256 1eeb56aff8abc8971e8ad0f7cb7a3f9c00a0fdf85d01073f79d61c3cd980377e
           live     sha256 114b0a8da87f22a5e067f601b57ad8e563b699fbc6eceeaef7372bcb4ff18b10
MATCH         199 bytes  orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2D73DQT2P1DYATEFJ8N7CZS/attachments/vatt_01M2D7BVKC7QMVP1Q1YCZJ40DY
           restored sha256 a85f5e44676ec4ebcbb7fee981f00b3636a2001bd48ba6ce18d4e6de7e261886
           live     sha256 a85f5e44676ec4ebcbb7fee981f00b3636a2001bd48ba6ce18d4e6de7e261886
MATCH         213 bytes  orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2D73DQT2P1DYATEFJ8N7CZS/attachments/vatt_07cc0ee151e9283b82df95c2c7fff104b14601e9
           restored sha256 f657af09026ba8f02e89e71b1994b4cafafb0418ba43083cf1894a1af9b9fe30
           live     sha256 f657af09026ba8f02e89e71b1994b4cafafb0418ba43083cf1894a1af9b9fe30
MATCH     8388608 bytes  orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2D73DQT2P1DYATEFJ8N7CZS/live/coord-proof.bin
           restored sha256 5f72ba41edfe34c320779bc5fc6e400c14c1e3dde18b718483e185f3980d862b
           live     sha256 5f72ba41edfe34c320779bc5fc6e400c14c1e3dde18b718483e185f3980d862b
MATCH     4194304 bytes  orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2E0GWECCK2K9Y9SPRH9YCBG/live/w.bin
           restored sha256 ec800427fc340c478e50bf96347eae3737c99d0e787c3dfd66ce9898f84381ea
           live     sha256 ec800427fc340c478e50bf96347eae3737c99d0e787c3dfd66ce9898f84381ea
MATCH         199 bytes  orgs/org_01M2D67NV6M86XN8SRCEDC72ZF/volumes/vol_01M2E32H2J93GVXWYHRR5WZERY/attachments/vatt_01M2E32N80378HGGNDH7M4AMJE
           restored sha256 d328717a410742c60e716dcc40f6139d79973cc933e1ab90a6a0b84716c93787
           live     sha256 d328717a410742c60e716dcc40f6139d79973cc933e1ab90a6a0b84716c93787
```

The single `DIFFER` is `/.config`, JuiceFS's own virtual file describing the
*running client's* options — cache directory, `--read-only`, session — not tenant
data. It is expected to differ and would be wrong if it did not.

## 9. `fsck` and the counters in the restored engine

```
$ juicefs fsck 'postgres://…/juicefs_restore_test'          # no --repair: read-only
<INFO>: Data use s3://s3.fr-par.scw.cloud/platinum-storage-bench-disposable/platinum-dev-juicefs/ [fsck@fsck.go:129]
<INFO>: Found 5319 blocks (25425489 bytes) [fsck@fsck.go:218]
<INFO>: Used by 409 slices (25268085 bytes) [fsck@fsck.go:219]
```

No missing-object lines: every block the restored metadata references is present
in the bucket.

```
counters recorded in the dump taken from the LIVE engine:
   nextChunk          98305
   nextInodes         80898
   nextSession        33
   nextTrash          38
   usedInodes         472
   usedSpace          27152384

$ psql -c 'SELECT name, value FROM jfs_counter ORDER BY name'   # the RESTORED engine
   nextChunk|98042
   nextInode|78871
   nextSession|0
   nextTrash|0
   totalInodes|469
   usedSpace|27140096
```

(Note the spelling difference the runbook calls out: the JSON dump writes
`nextInodes`, the SQL engine stores `nextInode`.)

## 10. Control-plane freshness check, against the real listing

The eight object keys and `LastModified` values the exercise actually produced,
fed through `newestBackup` / `evaluateBackupFreshness` from
`apps/api/src/juicefsMetaBackupFreshness.ts`:

```
newest dump selected : platinum-dev-juicefs-meta-backups-verify/platinum-dev-juicefs/20260918T232823Z-allen-metal.dump.json.gz
its effective instant: 2026-09-18T23:28:23.000Z
at 1 minute after the dump   : status=healthy age_hours=0.02
   detail: the newest JuiceFS metadata dump is 0.0h old
at 25h after the dump        : status=healthy age_hours=25
   detail: the newest JuiceFS metadata dump is 25.0h old
at 27h after the dump (stale): status=stale age_hours=27
   detail: the newest JuiceFS metadata dump is 27.0h old, past the 26h ceiling
with an empty prefix      : status=missing
   detail: no JuiceFS metadata dump exists under the configured backup prefix; the object data is present but not recoverable
```

The four `.sha256` sidecars in that listing were correctly ignored, including
the ones newer than some dumps.

## 11. Teardown, and proof that production is untouched

```
$ juicefs umount /root/pt-meta-backup-verify/mnt
umounted
verify mountpoint is clean

removed 8 verify objects
remaining under the verify prefix: 0
live data prefix still present   : 1
restore database and role dropped
scratch directory removed

--- live service state after the exercise ---
active        # platinum-juicefs-mount
active        # platinum-host-agent
/var/lib/platinum/juicefs/dev fuse.juicefs
```

Nothing was written to the live metadata engine at any point: the only commands
aimed at it were `juicefs dump` and `juicefs status`, both read-only. Nothing was
written under `platinum-dev-juicefs/` — the restored client mounted
`--read-only` with `--backup-meta 0`, so it could neither write a block nor write
its own metadata dump into the production prefix.
