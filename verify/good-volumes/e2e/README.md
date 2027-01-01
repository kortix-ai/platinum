# Volumes e2e harness

Real-VM acceptance for Volumes v1: contract section 15 plus the design doc's real-world scenarios. It drives the REST API directly (raw fetch, snake_case wire shapes), so an SDK bug cannot mask a server bug.

```bash
bun verify/good-volumes/e2e/run.ts --list
bun verify/good-volumes/e2e/run.ts                       # everything except slow + chaos
bun verify/good-volumes/e2e/run.ts --only c01,c02,rw-agent-swarm
GV_SLOW=1 bun verify/good-volumes/e2e/run.ts             # include slow scenarios
bun verify/good-volumes/e2e/run.ts --skip chaos,perf --bail
```

The harness reads `../.rig.env` (CP port, API key, admin token, org, S3) and `../.state/hosts.json` (the host-pinned templates `seed.sh` writes). Any value can be overridden by env (`GV_CP`, `GV_API_KEY`, ...). `GV_ONLY_HOST=h2` puts every host slot on that one host. Each run writes a JSON report with every metric sample to `../.state/e2e/`.

## Map

| id | contract / design | proves |
|---|---|---|
| c01 | 15.1 | Allen/George per-file LWW across two hosts |
| c02 | 15.2 | R1-R13, one case each (`GV_RULES=R2,R8` narrows it) |
| c03 | 15.3 | N writers (`GV_WRITERS`, `GV_MANY_SECS`): the final head equals a model replay of the server's own FIFO order, and no commit is lost |
| c04 | 15.4 | read-only: EROFS, no remount rw, 409 on commit, pull |
| c05 | 15.5 | sub_path chain, escapes, prefix-only commits, >10 GiB refusal (GV_SLOW, done with one repeated block so it costs one PUT) |
| c06 | 15.6 | file API with no sandbox, 10k-file upload, 5 GiB dedup (GV_SLOW / `GV_BIG_GIB`) |
| c07 | 15.7 | `sync` visible elsewhere within 2 s, `pt-vol commit` durability, busy pull names holder PIDs |
| c08 | 15.8 | pause/resume, stop/start, archive/unarchive, delete refusal, clone |
| c09 | 15.9 | tag, restore, fork with zero upload, pagination |
| c10 | 15.10 | every 4.5 error code except the ones owned by c05, c07 and c11 |
| c11a-f | 15.11 | chaos, through `lib/hostctl.ts` |
| c12a-c | 15.12 | single-driver Numbers bars (API latency, attach/commit/pull, in-VM fio and untar) |
| c13 | 15.13 | org override off gives a 404 |
| c14 | 15.14 | commit.json for every commit, and the S3 head rule equals the API head |
| rw-* | design Test plan | model store, checkpoint+resume across hosts, shared dataset, 4-agent swarm, SQLite |
| rt-* | red-team findings | poisoned merge job in a batch, S3 blip during merges, restore/fork/tag of swept commits, crafted dirents, pause with a failed freeze, clean reboot with an unflushed mount (`GV_CHAOS_REBOOT=1`), stale and gone generations, a template without volume support. Some read or simulate rows in the rig database (`GV_DB_URL`) |
| tt01 | drive-mode torture | 6-10 sandboxes on both hosts share one drive volume (RW, RO, subdir) under file churn, hot files, SQLite writers and readers, git repos, a 20k-file tree and a large file, then deliberate conflicts; audits convergence, each writer's folder against its own model, conflict copies, SQLite integrity, git fsck and sync latency (`GV_TT_SANDBOXES`, `GV_TT_SECS`, `GV_TT_CHAOS`, `GV_TT_GIT`; see `scenarios/torture.ts`) |

Concurrency bars (API mix 50 to 500 VUs, commit storm, mount storm) are in `../k6`.

## The oracle

`lib/model.ts` re-implements section 8.2 for regular files, and `lib/replay.ts` replays the server's head chain through it. Fast commits are applied as authored, and merges fold their `merged_from` in order. The result must equal the gateway listing. Writers record exactly what they changed per commit id. If the server folds a commit the harness did not author, or leaves out one it did, the run fails.

## Host faults, and what still needs a hand

- `lib/hostctl.ts` runs each fault over ssh with sudo on the dev hosts (`GV_SSH_KEY`, default `~/.ssh/id_ed25519`): SIGKILL of the agent (it returns once the CP would place on the host again), a 60-90 s drop of all outbound HTTPS (the S3 endpoint rotates over more v4 and v6 prefixes than lookups find), SIGKILL of the volume daemon, and journal matching by time. A hard reset is a real `sysrq b` and runs only with `GV_CHAOS_REBOOT=1`.
- c11f posts to `/internal/admin/vol/gc/run` (`{org_id?, retention?, dry_run?, now_ms?, wait?}`), which runs retention and the block sweep on demand. It answers 202 with a `run_id` at once; poll `GET /internal/admin/vol/gc/run/:id` until `state` is `done`, or pass `wait: true` to hold the request for the result (the scenarios do).
- The destructive half of c14 (drop PG rows in a scratch DB, rebuild, compare) needs a rebuild tool. Set `GV_REBUILD_CMD` once one exists.
- Cross-host portable RAM resume (c08) needs a way to force the resume host.
- Big uploads go through the driver's uplink: keep `GV_BIG_GIB` small from a laptop, or run from the load box.
