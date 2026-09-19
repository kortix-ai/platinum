# JuiceFS Git workspaces — checkpoints, restore, branches, merge

Executed 2026-09-19 against the live two-host rig.

| | |
|---|---|
| Control plane | `http://localhost:3082`, served from this worktree |
| Hosts | `em-trusting-jang` (`host_01M29CNQSN8H17FSG8H0S2857Q`), `allen-metal` (`host_01M29CPNJSJM87TW9XWARFRX18`) |
| Host agent | built from this branch, `agentVersion=uvgit-7`, deployed to both hosts (sha256 verified on each) |
| Volume | `vol_01M2VQW72CYQ6HN0F97CM72QS0` (shared JuiceFS) |
| Project | `uvgit-demo` |
| Guests | `sbx_01M2VQXNZDJANZPB5P06GE014F` on jang, `sbx_01M2VPFYNRKZP6Q1FB0WAK2C4S` on allen-metal |

Before this branch, **not one** of these cases passed: a workspace could not be
created at all. Eight defects were found and fixed; each is named in the case
it blocked.

---

## 1. Create a workspace, reach a usable state, mount it in the guest — PASS

Expected: `POST /v1/volumes/:id/git/workspaces` reaches `ready`, and the
worktree is mounted read-write in the guest.

```
$ POST /v1/volumes/vol_01M2VQW72CYQ6HN0F97CM72QS0/git/workspaces
  {"project_id":"uvgit-demo","sandbox_id":"sbx_01M2VQXNZDJANZPB5P06GE014F",
   "branch":"uvgit_d","mount_path":"/mnt/uvgit-d"}
{"workspace_id":"jfgw_c8ad0c2e6643d66a725f362707d31c71245d6ef2",
 "operation":{"id":"jfop_01M2WADJR55DRQR4N5MC44VP3Z","state":"pending","kind":"git_workspace_create",...}}

state: creating -> creating -> ... -> ready  head_commit f022803a7a5245308ecc09e2d07efc26e582e6fc
```

Guest:

```
ptsv-d7045a442ab9b9927af084e6 on /mnt/uvgit-d type virtiofs (rw,relatime)
total 8
drwx------ 2 root root 4096 Sep 19 07:52 .
drwxr-xr-x 7 root root 4096 Sep 19 07:52 ..
[exit 0]
```

Observed before the fix (`jfop_01M2W63TRF0ZNP1KE695XJFDJT`): operation
`failed` / `workspace_attachment_failed`, host log

```
[juicefs] volume.juicefs_attach failed on this host:
  JuiceFS attachment subpath is unavailable or escapes its authorized directory
```

Root cause and fix: **defects 1, 2, 3, 4, 5** below.

## 2. Write files in the guest through the workspace mount — PASS

```
$ cd /mnt/uvgit-d; printf 'alpha v1\n' > alpha.txt
  mkdir -p docs; printf 'doc v1\n' > docs/readme.md; md5sum alpha.txt docs/readme.md
809ffbc0b6456a7191096946a643ffaf  alpha.txt
580e3cce567197e8e7cebc9a39fa249a  docs/readme.md
[exit 0]
```

## 3. Create a checkpoint and list it — PASS

```
$ POST /v1/git-workspaces/jfgw_c8ad.../checkpoints {"message":"alpha v1 and docs"}
{"checkpoint_id":"jfgcp_70561eec96261b85a0a62d9b5b6ae86f3e4e9da3",
 "operation":{"id":"jfop_01M2WAEXX6EVQZEA49MME9C5JW","state":"dispatched","kind":"git_checkpoint",...}}

state: checkpointing -> ready
head_commit 27b3e4110350a3a1001a2ab05ddaa70266a717aa
head_tree   7cdcfbc373fd0f136470b774388277842e66a0b5
```

Listing after the second checkpoint:

```
$ GET /v1/git-workspaces/jfgw_c8ad.../checkpoints
[{"id":"jfgcp_09eb7a5212b126f2bc1ec89212d0aabeadb92e5c","branch":"uvgit_d",
  "commit":"0f346e51a3e09785becc0c66f89808276ee310ec","tree":"1b4e3392274c51c08519d5519bc7f12334468f03",
  "message":"alpha v2, add beta, drop docs","state":"ready",
  "created_at":"2026-09-19T07:53:20.509Z","completed_at":"2026-09-19T07:53:36.415Z","restored_at":null},
 {"id":"jfgcp_70561eec96261b85a0a62d9b5b6ae86f3e4e9da3","branch":"uvgit_d",
  "commit":"27b3e4110350a3a1001a2ab05ddaa70266a717aa","tree":"7cdcfbc373fd0f136470b774388277842e66a0b5",
  "message":"alpha v1 and docs","state":"ready",
  "created_at":"2026-09-19T07:52:58.017Z","completed_at":"2026-09-19T07:53:15.813Z","restored_at":null}]
```

Observed before the fix: the first checkpoint on a fresh workspace always
ended `conflicted` (**defect 6**).

## 4. Change the files, checkpoint again, read history and a diff — PASS

```
$ cd /mnt/uvgit-d; printf 'alpha v2 changed\n' > alpha.txt
  printf 'beta new\n' > beta.txt; rm docs/readme.md; md5sum alpha.txt beta.txt
d94641d9c53ab9b147d2d06fc9f31441  alpha.txt
65e064af411e537997e6d4f64e083973  beta.txt

checkpoint jfgcp_09eb7a52... -> ready
head_commit 0f346e51a3e09785becc0c66f89808276ee310ec
head_tree   1b4e3392274c51c08519d5519bc7f12334468f03
```

History:

```
$ GET /v1/git-workspaces/jfgw_c8ad.../log
0f346e51a3e09785becc0c66f89808276ee310ec	1789804404	alpha v2, add beta, drop docs
27b3e4110350a3a1001a2ab05ddaa70266a717aa	1789804382	alpha v1 and docs
f022803a7a5245308ecc09e2d07efc26e582e6fc	1789802340	Platinum project initialization
```

Uncommitted change, then status and diff:

```
$ cd /mnt/uvgit-d; printf 'alpha v3 uncommitted\n' > alpha.txt
$ GET /v1/git-workspaces/jfgw_c8ad.../status
{"status":" M alpha.txt\n"}
$ GET /v1/git-workspaces/jfgw_c8ad.../diff
{"diff":" alpha.txt | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n"}
```

Note: `status`, `diff`, `log` and `branches` are asynchronous host reads. The
first call after a host-agent restart frequently returns
`{"error":"Git workspace read did not complete within the bounded host wait","code":"unavailable"}`;
the next call a few seconds later succeeds. Every read above was retried at
most four times.

## 5. Restore to the first checkpoint, verified by checksum — PASS

```
$ POST /v1/git-workspaces/jfgw_c8ad.../restore {"checkpoint_id":"jfgcp_70561eec..."}
{"checkpoint_id":"jfgcp_70561eec96261b85a0a62d9b5b6ae86f3e4e9da3",
 "operation":{"id":"jfop_01M2WAGD4M9YWD3ATMFAS947VN","state":"dispatched","kind":"git_restore",...}}

state: restoring -> ready   head_commit 27b3e4110350a3a1001a2ab05ddaa70266a717aa
```

Guest, expecting the checkpoint-1 checksums and no `beta.txt`:

```
$ cd /mnt/uvgit-d; ls -R .; md5sum alpha.txt docs/readme.md; ls beta.txt
.:
alpha.txt
docs

./docs:
readme.md
809ffbc0b6456a7191096946a643ffaf  alpha.txt
580e3cce567197e8e7cebc9a39fa249a  docs/readme.md
ls: cannot access 'beta.txt': No such file or directory
[exit 2]
```

Both checksums are byte-identical to the ones written in case 2, the
uncommitted `alpha v3` edit is gone, and the files added after checkpoint 1
are gone.

Checkpointing again after the restore (the case that used to wedge the
workspace, **defect 7**):

```
$ cd /mnt/uvgit-d; printf 'alpha v1 then one more line\n' >> alpha.txt; md5sum alpha.txt
f70e1c6ecf83ae3f1cb091618edfc64f  alpha.txt
$ POST /v1/git-workspaces/jfgw_c8ad.../checkpoints {"message":"after restore"}
state: checkpointing -> ready
head_commit b6a2e11a36db24049652e2d3204a27ba9edb308f
head_tree   a76ea1e50ded0b832c1ecf1714854a5226fbe4d0

$ GET /v1/git-workspaces/jfgw_c8ad.../log
b6a2e11a36db24049652e2d3204a27ba9edb308f	1789804472	after restore
27b3e4110350a3a1001a2ab05ddaa70266a717aa	1789804382	alpha v1 and docs
f022803a7a5245308ecc09e2d07efc26e582e6fc	1789802340	Platinum project initialization
```

The rewound checkpoint is not lost — its own operation ref still pins it in
the canonical repository:

```
$ git --git-dir=<project>.git for-each-ref
0f346e51a3e09785becc0c66f89808276ee310ec commit refs/platinum/operations/checkpoints/jfgcp_09eb7a52.../jfop_01M2WAFKW1RWAS4QPHPGBD4PG1
```

## 6. Branches: list them, and two workspaces on one project diverging — PASS

A second workspace on the same project is the branch model here. `uvgit_d` was
created on jang; `uvgit_b` on allen-metal, both on project `uvgit-demo`, both
branched from the project default.

```
$ GET /v1/git-workspaces/<uvgit_d>/branches
main	9e1300ca14f1896130c2e4100329deadd4c91af5
uvgit_a	53a07a9f743d8ab6a9301e28629693a5b2431766
uvgit_b	e4caaf732d03ff2705e39b92df148a25cc5bc8a2
uvgit_d	b6a2e11a36db24049652e2d3204a27ba9edb308f
```

Diverging histories, read at the point both had one checkpoint:

```
uvgit_d: 0f346e51...  alpha v2, add beta, drop docs
         27b3e411...  alpha v1 and docs
         f022803a...  Platinum project initialization
uvgit_b: 631cc445...  gamma from the second host
         f022803a...  Platinum project initialization
```

`uvgit_a` is a branch whose workspace has since been deleted: branches outlive
their workspaces, which is why a workspace create now resumes an existing
branch rather than rewinding it.

## 7. Merge, including a conflict — PASS

Clean merge of `uvgit_d` into `main`:

```
$ POST /v1/git-projects/uvgit-demo/merge
  {"source_branch":"uvgit_d","target_branch":"main","message":"merge uvgit_d into main"}
{"merge_id":"jfgm_e5de46df030cf6b9d3b73e8f36e904f7587db835", ...}

$ GET /v1/git-projects/uvgit-demo/merges
jfgm_e5de46df... uvgit_d -> main ready  commit c277d7c28851d6c971bb72053c1bc94df070c1b0
```

Conflict, produced by adding an incompatible `alpha.txt` on `uvgit_b` after
`main` had taken `uvgit_d`'s:

```
$ cd /mnt/uvgit-b; printf 'alpha from branch b, incompatible\n' > alpha.txt
  ecec817b51731896e93d6e1189136226  alpha.txt
  checkpoint -> ready, head 2021357843322e3e0c6a3ca079a35778396feac3

$ POST /v1/git-projects/uvgit-demo/merge
  {"source_branch":"uvgit_b","target_branch":"main", ...}
jfgm_39d8a4fe... uvgit_b -> main conflicted  conflict_code git_conflict  commit null
```

The conflict leaves the canonical project untouched — `main` is still the
commit the previous merge produced:

```
$ git --git-dir=<project>.git for-each-ref refs/heads
c277d7c28851d6c971bb72053c1bc94df070c1b0 commit refs/heads/main
```

The host operation itself `succeeded` and reported the conflict as a result,
rather than failing: `{"conflicted": true, "sourceBranch": "uvgit_b", "targetBranch": "main"}`.

Resolved and re-merged:

```
$ cd /mnt/uvgit-b; rm -f alpha.txt      # gamma.txt remains
  checkpoint -> ready, head e4caaf732d03ff2705e39b92df148a25cc5bc8a2
$ POST /v1/git-projects/uvgit-demo/merge {"source_branch":"uvgit_b","target_branch":"main", ...}
jfgm_1c2a529f... uvgit_b -> main ready  commit 9e1300ca14f1896130c2e4100329deadd4c91af5
```

Before the fix, **every** merge reported `conflicted`, including the clean one
(**defect 8**).

## 8. Cross-host: two workspaces on one project, one per host — PASS

| Workspace | Branch | Sandbox | Host |
|---|---|---|---|
| `jfgw_c8ad0c2e6643d66a725f362707d31c71245d6ef2` | `uvgit_d` | `sbx_01M2VQXNZDJANZPB5P06GE014F` | em-trusting-jang |
| `jfgw_d8142d493495c0389eda59ed12329678fe670fe0` | `uvgit_b` | `sbx_01M2VPFYNRKZP6Q1FB0WAK2C4S` | allen-metal |

Both hold live virtio-fs exports of the same JuiceFS volume, both checkpoint
into the same canonical project, and the same merge took both branches into
`main`. Reading the branch listing through each workspace — each read is
served by that workspace's own host — returns identical state:

```
branches via uvgit_b (allen-metal)        branches via uvgit_d (em-trusting-jang)
main     9e1300ca14f1896130c2e41003...    main     9e1300ca14f1896130c2e41003...
uvgit_a  53a07a9f743d8ab6a9301e2862...    uvgit_a  53a07a9f743d8ab6a9301e2862...
uvgit_b  e4caaf732d03ff2705e39b92df...    uvgit_b  e4caaf732d03ff2705e39b92df...
uvgit_d  b6a2e11a36db24049652e2d320...    uvgit_d  b6a2e11a36db24049652e2d320...
```

---

## Defects found and fixed

| # | Defect | Symptom | Fix |
|---|---|---|---|
| 1 | The attach opened `workspaces/<id>` without creating it, and nothing else ever created it — the workspace bootstrap that would runs only after the attach is proven | every first create: `workspace_attachment_failed`, host `JuiceFS attachment subpath is unavailable or escapes its authorized directory` | the control plane names the workspace on the attach, read from the locked workspace row; the host creates exactly that one derived directory with the confined openat2 walk the bootstrap already used |
| 2 | `juicefsAttachmentMeta.UnmarshalJSON` rebuilds the struct field by field, so a field missing from the decoder is dropped in silence | the declaration from fix 1 arrived empty and the attach went on refusing the directory it was told to create | listed in the decoder, with a regression test |
| 3 | The control plane sent `workspaceGeneration` as a number; the host parses it as a canonical decimal string | *every* Git command refused before doing anything: `JuiceFS operation intent was not durably recorded` | send the canonical decimal string |
| 4 | The project admission sum is a Postgres bigint, which arrives as a string; adding the requested quota concatenated digits | any org that already owned one Git project was refused every further one with `juicefs_git_project_quota_exhausted`, whatever its real capacity | compare as a number |
| 5 | Workspace delete demanded the canonical bare repository, which a create that failed before bootstrap never had | the failed workspace could never be retired, and a sandbox may own only one — so the sandbox was stranded | accept the missing project only when the whole project namespace is positively absent |
| 6 | A workspace branch was never published into the canonical project | first checkpoint always `conflicted`: its force-with-lease named a commit for a ref the project never held. Also: branch invisible in the listing, nothing to merge | publish the branch at its base commit under an expect-absent lease; resume an existing branch instead of rewinding it |
| 7 | Restore rewound local HEAD and the worktree but left the project branch ahead | every workspace was one restore away from never checkpointing again | rewind the branch with the worktree, under a lease on the commit the workspace believed it held; already-at-target is success, so a replay is idempotent |
| 8 | `git merge` was given no committer identity (only the following `commit` was), in an environment with no config to fall back on | every merge died on "unable to auto-detect email address", reported to the caller as `conflicted` | pass the identity to `merge` too |

Also fixed: the branch listing emitted the four characters `%x09` instead of a
separator, because `for-each-ref` does not expand `%x09`.

## Observations, not fixed

- **A workspace purge is reported uncertain on its first attempt.** The
  post-purge accounting readback runs `juicefs quota check` immediately after a
  skip-trash `rmr`, and the counters have not settled, so the operation returns
  `JuiceFS post-effect evidence is uncertain: Git workspace purge accounting`.
  The control plane retries and the second attempt succeeds
  (`jfop_01M2W9MCVRDWVSVJ2XHETYHYG8`, `attempt 2`, `succeeded`), so a delete
  converges — it just takes an extra round trip every time.
- **Async reads are cold on a fresh host agent.** The first `status`/`diff`/
  `log`/`branches` after a restart usually answers
  `{"code":"unavailable"}`; a retry a few seconds later succeeds.
- **Workspace `state: conflicted` is terminal from the API.** A conflicted
  workspace cannot be checkpointed again (`Git workspace volume is not ready for
  checkpoint`), and the only way forward found here was delete and recreate.
  With defects 6 and 7 fixed no case in this run reached `conflicted`, but
  there is still no documented recovery path from it.

## Rig changes made for this run

- `juicefsVolumeMaxRwAttachments` for the test org raised 4 -> 8 and
  `juicefsVolumeMaxMountedPerSandbox` 4 -> 6, via
  `PATCH /internal/admin/org-overrides/:orgId`. The shared volume already had
  four live read-write attachments belonging to other work, so a second Git
  workspace could not be admitted. **Restore these to 4 and 4 when the rig is
  done with.**
- Host agent on both hosts replaced with a build from this branch
  (`uvgit-7`). Backups: `/usr/local/bin/host-agent.uvgitbak` (the build that
  was live when this run started) alongside the pre-existing
  `host-agent.uvbak`.

## Regression check

`go test ./cmd/host-agent/` on `em-trusting-jang`, run twice from the same
tree: once with this branch's host changes reverted, once with them applied.
Both runs fail the same 55 tests — all of them environmental (they want root,
`/var/lib/platinum` state, or the repo checked out at a fixed relative path).

```
55 /tmp/uvgit-base-fails.txt      (this branch's host changes reverted)
55 /tmp/uvgit-new2-fails.txt      (this branch)
=== NEW FAILURES vs baseline ===   (empty)
=== FIXED vs baseline ===          (empty)
```

New host tests, run on Linux: `TestJuiceFSGitWorkspaceAttachmentDeclaration`,
`TestJuiceFSGitWorkspaceIdentityIsExportAuthority`,
`TestJuiceFSAttachmentMetaDecodesTheWorkspaceDeclaration` — all pass.

Control plane: `bun test src/juicefsAttachmentDispatch.test.ts
src/api/juicefsGitWorkspaces.test.ts src/api/juicefsGitWorkspaces.route.test.ts`
— 35 pass, 0 fail. `tsc --noEmit` clean.

## Rig state left behind

The two workspaces above were deleted after the run, and
`juicefsVolumeMaxRwAttachments` / `juicefsVolumeMaxMountedPerSandbox` were put
back to 4 and 4. The shared volume is back to the three pre-existing
`/mnt/shared` attachments it had before this run.

The `uvgit-demo` project is kept — it holds the branches, checkpoints and
merges above. Note that it and the pre-existing failed `agentmem` project
together reserve the org's whole 20 GiB Git project aggregate, so deleting one
of them is a precondition for creating a third project.
