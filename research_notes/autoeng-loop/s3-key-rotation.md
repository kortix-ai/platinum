# Prod S3 key rotation (least privilege) + hugepage release: prepared 2026-10-17, NOT rolled out

Status: the new identity exists and is verified. **No prod host, CP or IAM object was changed**
beyond creating the new identity. Roll out only after the train 3 canary/fleet decision
(≥ 2026-10-18 00:17 UTC, after the fleet roll): touching a host earlier contaminates the
canary measurement.

## 1. Why: the key on every prod host is an org admin

- Every prod host and the prod CP authenticate to S3 with `PT_S3_ACCESS_KEY=<the platinum-prod user key, ID SCWK…10HA>`.
  `PT_VOLUME_S3_*` uses the same key and the same secret.
- **It is not an application key.** It is a user API key: user `7b698f3e-…`, description
  "platinum-prod", default project `platinum-prod` `fb547a3d-…`.
- That user is a member of the **Administrators, Editors and Billing Administrators** groups
  of org `7813896c-…` (read via the IAM API, 2026-10-17).
- **Blast radius:** a shell on any prod host can administer the whole Scaleway organization:
  IAM, billing, every project including Justavps, dev, bench and agent1.
- **New hosts get it automatically:** the install script forwards the CP's `PT_S3_*` to every
  host it installs (`apps/api/src/server.ts` ~1116).

**Where the old key lives today:**
- every prod host: `/etc/platinum/host.env` and 7 `host.env.bak*` files;
- `.121`: `/etc/platinum/juicefs.env`;
- prod CP: `/etc/platinum.env` and ~11 `platinum.env.bak.*` files;
- the dotenvx prod profile (`apps/api/.env.prod`, encrypted).

## 2. What the hosts and the CP actually use

Hosts use minio-go, from `hosts/host-agent/internal/{s3,cas,volgw,volimg}` and `cmd/host-agent`.

| op | used for |
|---|---|
| GetObject (×12) | CAS chunk fetch, snapshot/template fetch, volume images |
| PutObject (×5) | CAS chunk upload, manifests, stop-snapshot publish |
| StatObject (×4) | HEAD before fetch / dedup |
| CopyObject (×4) | CAS promote (`cas/upload.go`, `materialize.go`), volume image rename (`volimg/store.go`) |
| NewMultipartUpload / PutObjectPart / Complete / Abort | large snapshot uploads (`s3/s3.go` ~396) |
| ListObjects (×1) | `s3/s3.go` ~758 |
| RemoveObject (×1) | `s3/s3.go` ~794 |

- **Buckets the hosts use:** `platinum-production` only (nl-ams, prefix `prod`).
- **`PT_VOLUME_S3_BUCKET=platinum-shared-volumes`:** read by no code (`git grep` finds nothing in
  `hosts/` or `apps/api/src`), and the bucket answers 404/NoSuchBucket for both keys in this
  project. It's a dangling setting.
- **The CP** (Bun `S3Client` + `apps/api/src/vol/s3.ts` SigV4) uses:
  - GET, PUT, HEAD, DELETE (cas-gc, reapers: ~80 delete call sites), LIST, COPY, multipart,
    and presigned GET;
  - on `platinum-production`, plus the JuiceFS / storage-node bucket `platinum-juicefs-prod`
    (`PT_JUICEFS_S3_*`, project `fb547a3d`). That bucket also returns 404 for these keys in
    nl-ams, so find its real project and region before rotating the CP.
- **No consumer needs bucket admin:** none creates or deletes buckets, or sets policy, lifecycle
  or CORS. Bucket lifecycle is set by hand.

## 3. The new identity (created 2026-10-17)

| object | id |
|---|---|
| IAM application | `platinum-prod-hosts-s3` = `f0647a97-7691-4318-88a7-683cccd0cb57` |
| policy | `platinum-prod-hosts-s3` = `7539747c-7fbd-4147-8576-6143ff150de8` |
| rule | ObjectStorageObjectsRead, ObjectStorageObjectsWrite, ObjectStorageObjectsDelete, ObjectStorageBucketsRead on project `platinum-prod` (`fb547a3d-…`) only |
| API key | access key `SCWN…P8X4`, default project `platinum-prod` |
| secret | **only** on the CI controller (163.172.177.145): `/etc/platinum/prod-hosts-s3.env`, root, mode 600, in host.env format (`PT_S3_ACCESS_KEY/SECRET_KEY` + `PT_VOLUME_S3_ACCESS_KEY/SECRET_KEY`). The CP staging copy was shredded. |

**Verified from the CI controller (a non-prod box), 2026-10-17 15:11 UTC** (`/root/keycheck-result.json` there):

| check | result |
|---|---|
| `platinum-production`: put, head, get, list (scratch `_keycheck/` prefix), copy, multipart create+abort, get-bucket-location, delete | allowed (all 8) |
| `platinum-production`: put bucket policy, delete bucket | denied (AccessDenied) |
| create bucket in platinum-prod | denied (AccessDenied) |
| IAM users, IAM api-keys, account projects | 403 |
| VPC, baremetal | 403 |
| instance servers / rdb instances (prod, bench, dev projects) | 200 with **0 items, including the bench project, which has instances**, so lists are filtered to nothing: no visibility |

Residual scope: IAM grants per project, so the key also sees the CI-runner production project (the other
bucket in project platinum-prod). Hardening it to `platinum-production` only takes a bucket
policy on the CI-runner production project that denies application `f0647a97…`. Do that later, carefully:
a bucket policy restricts every principal not listed in it.

## 4. Rollout (after the fleet roll; each step reversible)

0. **Preconditions:**
   - the train 3 fleet roll is done, and no canary measurement window is open;
   - #1651 (restart releases claims) is on prod, or the roll uses `deploy-hosts`, which drains
     before the restart;
   - the prod synthetic is green.
1. **Canary host: one control host, e.g. `.125`.**
   1. Back up: `sudo cp -p /etc/platinum/host.env /etc/platinum/host.env.bak-s3rot-$(date +%s)`.
   2. Swap the 4 key lines **from the controller file via stdin** (never argv, never printed),
      e.g. on the controller:
      `sudo cat /etc/platinum/prod-hosts-s3.env | ssh <host> 'sudo python3 /tmp/swap-keys.py /etc/platinum/host.env'`.
      The script replaces only `PT_S3_ACCESS_KEY`, `PT_S3_SECRET_KEY`, `PT_VOLUME_S3_ACCESS_KEY`
      and `PT_VOLUME_S3_SECRET_KEY`, keeps mode 600, and writes atomically.
   3. Restart through the documented path: `deploy-hosts.yml --ref prod --sha <prod head>
      environment=Production hosts=<ip>`. It drains, restarts and gates on health, and
      host.env is re-read on restart.
2. **Verify for 1 h on that host:**
   - the agent journal shows 0 of `AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId|403`;
   - `snap → S3 elapsed` lines continue (stop-snapshot publish);
   - a remote resume served from this host keeps its state: giga `startkind.resume.remote`
     style, or stop + evict + start a giga box placed there;
   - a cold template fetch works;
   - a volume commit works (`vold … commit … uploaded=`);
   - the prod pulse and journey stay green;
   - CAS upload and download counters match the control hosts.

   **Rollback:** restore `host.env.bak-s3rot-*` and redo the restart. The old key stays valid
   until step 6.
3. **Fleet:** one host at a time, with the same swap, restart and a 15-min check.
   - `.121`: also swap `/etc/platinum/juicefs.env` if its JuiceFS mount uses the key. Check
     first; the JuiceFS bucket may live in another project and need its own key.
   - `45.81.254.124` is not reachable with our SSH key: rotate it through deploy-hosts or by
     whoever has access.
4. **New hosts:**
   - **Code change:** the install script forwards `PT_HOST_S3_ACCESS_KEY/SECRET_KEY` when set,
     else `PT_S3_*`.
   - **Config:** add those to the dotenvx prod profile **via stdin** (docs/env-management.md;
     `env:set` takes the value as argv, so use dotenvx's library with the profile's public
     key, as #1627 did), so new hosts never receive the CP's key again.
5. **CP:**
   - Create a second key on a separate application `platinum-prod-cp-s3`, with the same
     permission sets plus the JuiceFS bucket's project.
   - Put it in the dotenvx prod profile (`PT_S3_*`, `PT_VOLUME_S3_*`, `PT_JUICEFS_S3_*`) via
     stdin, in a PR, then deploy-cp.
   - Verify: cas-gc, reapers and presigned downloads work, the storage node reaches its
     upstream, and the CP journal shows 0 S3 403s.
6. **Revoke the old user key** once no consumer remains:
   1. grep `SCWK…10HA` across `/etc` on every host, the CP and the CI controller;
   2. run 24 h with no S3 403s anywhere;
   3. delete the API key in IAM. It can't be restored; the rollback is a new key;
   4. then shred the `*.bak*` env files that still hold the old secret;
   5. separately, ask whether user `7b698f3e` needs Administrators/Billing at all.
7. **Re-run the permission matrix** (`keycheck.py` on the controller) against the live host key.

## 5. Hugepage release (PR #1659), after the fleet roll

Read-only check, 2026-10-17. On all 5 reachable hosts (.121, .122, .124, .125, .126):
`HugePages_Total=4096`, `Free=4096`, `Rsvd=0`, 2 MB pages (8 GiB each). `/dev/hugepages`
holds 0 files (checked on .125). CH runs with `--memory size=…M,thp=on,shared=on`, without
`hugepages=on`, so the pool backs nothing. It dates from the MVP commit c74671bb0.

- **Per host, during a quiet hour:**
  1. confirm the precondition `HugePages_Free == HugePages_Total && HugePages_Rsvd == 0`;
  2. `sudo sysctl -w vm.nr_hugepages=0`;
  3. `sudo rm /etc/sysctl.d/99-platinum-hugepages.conf`;
  4. expect MemAvailable to rise by ~8 GiB.
- **Rollback:** `sudo sysctl -w vm.nr_hugepages=4096`, then restore the file (`vm.nr_hugepages = 4096`).
- **Effect on placement:**
  - `mem_used_pct` drops by ~2.1 points per host (8 of 386 GB). The host refuse line
    (`host_ram_refuse_pct` 90) moves from ~327 GB to ~335 GB of guest RAM.
  - Admissions barely change today. With #1654 the binding memory gate is the VM slice
    (`MemoryHigh` 309 GB; refuse at 95% ≈ 294 GB), which hugetlb doesn't affect.
  - Allocation (`ram_total_mb` × 1.3) is unchanged, since MemTotal includes hugetlb.
  - The real gain is **+8 GiB of host headroom per host (~40 GiB on the 5 reachable hosts)**
    for page cache, host services and OOM margin.
- **New hosts:** #1659 makes bootstrap reserve nothing, and release an old pool only when unused.
