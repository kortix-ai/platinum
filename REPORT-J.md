# REPORT-J: virtiofsd and `RWF_APPEND` on Shared Volumes

Lane J. Worktree `/Users/allenabraham999/pt-campaign/j-virtiofsd`, branch `fix/j-virtiofsd`,
based on `426e43aa` (`origin/landing/shared-volumes`). No live-rig experiment was run: host
contact was read-only (`ps`, `nm`, `findmnt`, `stat`, `dpkg`, `--version`, and two binary copies).
Nothing was restarted, replaced or deleted.

---

## 0. Bottom line

**The defect as briefed does not exist.** virtiofsd *is* applying `RWF_APPEND` to writes on host
fds that the guest opened `O_APPEND`. It does so unconditionally, on **both** fleet versions, with
no flag, option or build switch that turns it off, and the flag reaches `pwritev2(2)` intact. I
proved this three ways: upstream source for 1.10.0 and 1.13.2, the compiled instruction stream of
the two binaries actually deployed on `allen-metal` and `jang`, and the absence of any
counter-option in `main.rs`.

**The measurement that "pins" the defect does not pin it.** Control row 3 (two guests, same host,
`pwritev2(RWF_APPEND)` through virtio-fs, 400/400) is asserted to show that "the flag survives the
whole path". It cannot show that. **Linux never puts `RWF_APPEND` on the FUSE wire.** The guest
kernel consumes `RWF_APPEND` locally as `IOCB_APPEND` and sends the server the file's *open* flags,
which for that test do not include `O_APPEND`. So row 3 exercises the **non-append** branch of
virtiofsd, and row 4 (`>>`) exercises the **append** branch. Read correctly, rows 3 and 4 say the
opposite of the brief: the lossy row is the one where virtiofsd *does* apply `RWF_APPEND`.

**Where that leaves the real bug.** Applying `RWF_APPEND` makes an append atomic *per host inode*,
under the host kernel's `inode_lock`. It therefore fixes nothing across hosts, because each host
kernel holds its own cached `i_size` for the JuiceFS inode; that is the cross-host row, it is
architectural, and `RWF_APPEND` is already applied there and still loses. It *should* make the
same-host row clean, and **RIG.md's own earlier campaign measured exactly that** ("Concurrent
`O_APPEND` from two sandboxes did not lose data (400/400 lines)"). The two campaigns disagree on
that one cell. I verified the one topology fact that cell depends on: two same-host attachments to
one volume land on the **same host inode** (same `st_dev`, same `st_ino`), so the host inode lock
does cover them.

**So: no virtiofsd patch, no fork, no version bump, no argv change.** I have not changed a line of
the data path, and I explain below why each of those four options is either a no-op or a
regression. What I did ship is the instrument that turns this from an argument into a
one-command answer on hardware, `infra/scripts/verify-shared-volume-append.sh`, plus the exact
rows I want the coordinator to run.

---

## 1. What is actually deployed

| | `allen-metal` (100.85.91.114) | `em-trusting-jang` (100.84.113.65) |
|---|---|---|
| distro | Ubuntu 26.04 LTS | Ubuntu 24.04 |
| virtiofsd package | `1.13.2-6ubuntu0.1` | `1.10.0-1ubuntu0.1` |
| real binary | `/usr/libexec/virtiofsd` (symlinked from `/usr/local/bin/virtiofsd`) | same |
| sha256 | `18f9405bf4fab483e55c9d047b74069c5ed40086391b6c57b1a111f1c114482c` | `e256a63975f3ba343d651ce001fdc1f1128a5967612f0f102ab1387727ead140` |
| imports `pwritev2` | yes (`pwritev2@GLIBC_2.26`) | yes |

Shared-Volume daemon argv, live on `allen-metal`:

```
/usr/local/bin/virtiofsd --socket-path .../juicefs-ptsv-<hash>.sock \
  --shared-dir /var/lib/platinum/juicefs/attachments/vatt_<id>/export \
  --sandbox chroot --cache never
```

Built by `launchVirtiofsdWithPolicyAndUnit` (`hosts/host-agent/cmd/host-agent/cgroup.go:404-448`)
and rewritten to `--cache never` by `setSharedVolumeVirtiofsdCacheNever`
(`hosts/host-agent/cmd/host-agent/shared_volumes.go:1491-1506`). **No `--writeback`, no
`--thread-pool-size`.** Guest kernel is `7.0.0-29-generic` (modules staged at
`/var/platinum/data/templates/_kernel/modules/7.0.0-29-generic`), not the 6.8 the earlier analysis
assumed. It does not matter: the code path in question is byte-identical from 6.8 to master.

Topology, checked live (this is the fact the same-host cell rests on):

```
/var/lib/platinum/juicefs/dev                                      st_dev=42 st_ino=1
.../attachments/vatt_01M2D7BVKC7QMVP1Q1YCZJ40DY/export             st_dev=42 st_ino=61975
.../attachments/vatt_07cc0ee151e9283b82df95c2c7fff104b14601e9/export st_dev=42 st_ino=61975
```

Both are bind mounts of the single `fuse.juicefs` superblock (`findmnt` shows one parent mount id
34 and per-attachment `FSROOT` subpaths). Two same-host attachments to the same volume therefore
share host inodes, and a host-side append on one is serialised against the other by the host
kernel's `inode_lock`.

---

## 2. Finding 1: the flag is not lost. It is applied.

### 2.1 Source, both fleet versions

`src/passthrough/mod.rs`, `do_open` (1.13.2 line 934, 1.10.0 identical):

```rust
// We need to clean the `O_APPEND` flag in case the file is mem mapped or if the flag
// is later modified in the guest using `fcntl(F_SETFL)`. We do a per-write `O_APPEND`
// check setting `RWF_APPEND` for non-mmapped writes, if necessary.
let mut flags = flags & !(libc::O_APPEND as u32);
```

`src/passthrough/mod.rs`, `write` (1.13.2 line 1857, 1.10.0 the same two lines):

```rust
let is_append = flags & libc::O_APPEND as u32 != 0;
let flags = (!delayed_write && is_append).then_some(oslib::WritevFlags::RWF_APPEND);
r.write_to_file_at(f.get_file(), size as usize, offset, flags)
```

The prior analysis (`g2-append-alt/PLAN-APPEND.md` section 2.2c) could not fetch `oslib` and left
open that it might drop the flag. **It does not.** `src/oslib.rs:453`:

```rust
pub unsafe fn writev_at(fd: BorrowedFd, iovecs: &[libc::iovec], offset: i64,
                        flags: Option<WritevFlags>) -> Result<usize> {
    let flags = flags.unwrap_or(WritevFlags::empty());
    let bytes_written = check_retval(unsafe {
        writev::pwritev2(fd.as_raw_fd(), iovecs.as_ptr(), iovecs.len() as libc::c_int,
                         offset, flags.bits())
    })?;
```

with `const RWF_APPEND = 0x00000010;` and a compile-time assertion against `libc::RWF_APPEND`
(`src/oslib.rs:413,433`). The intermediate hops (`descriptor_utils.rs:256 write_to_file_at`,
`file_traits.rs:117 write_vectored_at_volatile`, `server.rs:34 ZcReader::write_to_file_at`) all
take `flags` as a parameter and pass it through unchanged. `server.rs:609-640` reads
`WriteIn { ..., write_flags, ..., flags }` off the wire, sets
`delayed_write = write_flags & WRITE_CACHE`, and hands `flags` to the filesystem. `WriteIn`'s
layout matches `struct fuse_write_in` field for field and
`WRITE_CACHE/WRITE_LOCKOWNER/WRITE_KILL_PRIV` are `1<<0 / 1<<1 / 1<<2`, correct.

`--cache never` sets `OpenOptions::DIRECT_IO` (`passthrough/mod.rs:970`), so guest writes never take
the writeback path and `delayed_write` is never true. `--writeback` is the only thing that would
suppress the append branch, and the host agent does not pass it.

### 2.2 The deployed binaries, not just the source

Both packages are stripped, so I disassembled them. Each binary contains **exactly one**
`pwritev2` call site, and in both the flags argument (`%r8d`, the 5th argument) is a conditional
move from the caller's `Option<WritevFlags>`:

1.13.2 (`allen-metal`), at `0x203fd5`:

```
203fd5:  xorl    %r8d, %r8d          ; flags = 0
203fd8:  testb   $0x1, %dl           ; Option discriminant
203fdb:  cmovnel %eax, %r8d          ; Some(v) -> flags = v
203fdf:  movq    %r15, %rsi
203fe2:  movl    %r14d, %edx
203fe5:  callq   *0x138d85(%rip)     # 0x33cd70 = pwritev2@GLIBC_2.26
```

1.10.0 (`jang`), at `0x200f4e`:

```
200f4e:  movl    -0x30(%rbp), %r8d
200f52:  testl   %r8d, %r8d
200f55:  cmovnel 0x10(%rbp), %r8d
200f60:  callq   *0xff3ca(%rip)      # 0x300330 = pwritev2@GLIBC_2.26
```

The flags value is threaded to the syscall in both builds. Neither Ubuntu build removed the
branch. There is no `main.rs` option that disables it (`-o no_append` does not exist).

**Conclusion: the brief's one sentence is false. There is nothing here to fix.**

---

## 3. Finding 2: how the guest's `O_APPEND` intent reaches virtiofsd, and what row 3 really measured

This is the part the brief asked me to work out, and it is where the analysis turns.

The guest kernel resolves `O_APPEND` into an offset before FUSE sees the write, exactly as the
brief says. `fuse_direct_write_iter` takes `inode_lock` (exclusive, because `IOCB_APPEND`), calls
`generic_write_checks`, which sets `iocb->ki_pos = i_size_read(inode)` from the *guest's* cached
size, and the WRITE request carries that offset. So the offset on the wire is an offset, not an
intent, and it is stale by construction on a shared file.

But the intent is **also** on the wire, in a second field. `fs/fuse/file.c`:

```c
static unsigned int fuse_write_flags(struct kiocb *iocb)
{
	unsigned int flags = iocb->ki_filp->f_flags;

	if (iocb_is_dsync(iocb))
		flags |= O_DSYNC;
	if (iocb->ki_flags & IOCB_SYNC)
		flags |= O_SYNC;

	return flags;
}
```

and both write senders use it: `fuse_send_write` (direct-IO path, line 1079) and
`fuse_send_write_pages` (page-cache path, line 1130) both do
`inarg->flags = fuse_write_flags(iocb)`. I checked v6.8, v6.12, v6.17 and master: **this function
is unchanged in all of them.** So:

- A guest fd opened `O_APPEND` has `O_APPEND` in `f_flags`, the WRITE carries it, and virtiofsd
  takes the `RWF_APPEND` branch. **This is the `>>` row.**
- A guest doing `pwritev2(fd, iov, off, RWF_APPEND)` on a fd opened *without* `O_APPEND` sets only
  `IOCB_APPEND` on the kiocb. `fuse_write_flags` does not map `IOCB_APPEND` back to `O_APPEND`.
  The WRITE carries no `O_APPEND`, and virtiofsd writes at the guest's offset with no flag.
  **This is control row 3.**

The FUSE protocol has no append operation and no "append" bit of its own; `fuse_write_in.flags` is
the file's current open flags and nothing else. There is no version of Linux in which a
guest-issued `RWF_APPEND` appears at the server.

### What the table says once you label the branches

| row | placement | mode | branch virtiofsd takes | result |
|---|---|---|---|---|
| 1 | 2 host procs, 1 host | `pwritev2(RWF_APPEND)` | n/a (no virtio-fs) | 400/400 |
| 2 | 2 host procs, 2 hosts | `pwritev2(RWF_APPEND)` | n/a | 400/400 |
| 3 | 2 guests, 1 host | `pwritev2(RWF_APPEND)` | **plain positioned write** | 400/400 |
| 4 | 2 guests, 1 host | `>>` | **`RWF_APPEND` applied** | 281-304/400 |
| 5 | 2 guests, 2 hosts | `>>` | **`RWF_APPEND` applied** | 249-269/400, 5-28 torn |

Row 5 is the strongest single argument against the brief's fix: virtiofsd applies `RWF_APPEND`
there, with the same code and the same flags, and it still loses 33%. Even if the flag *had* been
missing, adding it would not have fixed the cross-host row, because `RWF_APPEND` is resolved by the
*host* kernel against the *host's* cached `i_size` for the JuiceFS inode, and two hosts have two
such caches that diverge. That is `PLAN-APPEND.md` section 2.1 and it is right.

Row 2 deserves a note too: two host processes on two hosts with `RWF_APPEND` measured 400/400 as a
"control", which contradicts the FIX-PHASE line "host shells on different hosts still lose and
tear" and contradicts section 2.1's mechanism. One of those two cross-host host-shell runs is
wrong. It matters, because row 2 is the row that would tell us whether JuiceFS serialises
`RWF_APPEND` fleet-wide, and if it genuinely does then the whole cross-host story needs rewriting.

### The same-host cell is in dispute with the rig's own records

Row 4 should be 400/400 given everything above: one host, one JuiceFS superblock, one host inode
(verified, section 1), `RWF_APPEND` applied (verified, section 2), host kernel picks the offset
under `inode_lock`, and row 1 shows the host honours `RWF_APPEND` on this filesystem. And RIG.md's
"known-and-by-design" list from the *previous* campaign records precisely that:

> Concurrent `O_APPEND` from two sandboxes did not lose data (400/400 lines).

The FIX-PHASE section then records the opposite. I cannot resolve that from a keyboard, and the
three things that would make row 4 lose while row 1 is clean are all outside virtiofsd:

1. the two sandboxes were not actually co-located (the rig database settles this: compare
   `sandboxes.host_id`, do not trust the harness's intent);
2. a writer did not finish and a short count read as loss (the earlier harness never checked for
   `done`; mine does);
3. the host kernel's cached `i_size` for that inode moved backwards between appends, which needs a
   GETATTR reply shorter than what was already written. JuiceFS's `UpdateLength` folds the
   in-flight writer length into `GetAttr` precisely to stop that, but it is the one hypothesis with
   a real mechanism and it is testable (section 6, row W4).

---

## 4. The crux: is re-applying `RWF_APPEND` correct, or merely convenient?

**Correct, and required. Not convenient.** The argument, in the order the objections come:

1. **It is the contract, not a heuristic.** `fuse_write_in.flags` is *defined* as the writing
   file's open flags. Upstream states the server's obligation in `src/filesystem.rs:490-496`: with
   writeback caching disabled "the file system is expected to properly handle `libc::O_APPEND` and
   ensure that each write is appended to the end of the file". A passthrough server that ignored it
   would be silently non-conforming, and would be *less* correct, because the offset it fell back
   on is a per-guest cached `i_size` that is stale by construction the moment two sandboxes share
   a file.

2. **It cannot reorder.** One FUSE WRITE becomes one `pwritev2`. Within a guest handle the guest
   kernel serialises writes under `inode_lock`, taken *exclusively* whenever `IOCB_APPEND` is set
   (`fuse_direct_write_iter`), so a single writer's appends reach the daemon in order. The device
   is `num_queues=1` and the daemon runs with no thread pool, so the daemon does not reorder them
   either. Across writers there is no order to preserve.

3. **It cannot duplicate.** `RWF_APPEND` makes the kernel *ignore* the supplied offset, it does not
   add to it. Each request is written once.

4. **It cannot break a non-append writer sharing the file.** The flag is derived per write from the
   flags of the writer that issued it. A peer doing plain `pwrite` sends no `O_APPEND` and gets a
   positioned write. Two guests, one appending and one overwriting, each get what they asked for.

5. **Per-write is the right granularity, and open-time caching would be the incorrect variant.**
   The obvious "improvement" (record `O_APPEND` in `HandleData` at open, apply `RWF_APPEND` to
   every write on that handle) is wrong: `fcntl(F_SETFL)` has no FUSE operation, the guest kernel
   just updates `f_flags` locally, and the next WRITE carries the new flags. A guest that clears
   `O_APPEND` would keep appending forever. Upstream's comment in `do_open` says exactly this. Do
   not take that shortcut if anyone proposes it later.

6. **No performance cliff.** `pwritev2` with flags is the same syscall, once per FUSE WRITE, that
   `pwritev` would have been. Nothing is added per write.

**The one place it is not sound**, which I did find and which is real: `ZcReader::write_to_file_at`
(`src/server.rs:34-52`) retries short writes in a loop, advancing `off` and **keeping the
`RWF_APPEND` flag**. With the flag set, the recomputed `off` is ignored, so if a peer appended
between the partial write and the retry, the remainder lands after the peer's bytes and the record
is torn. There is no fix, because a partial append is non-atomic by nature: dropping the flag on
the retry would write the remainder at a stale offset instead, which is worse. It is rare (a short
`pwritev2` needs a mid-write error or an `ENOSPC` boundary) and it cannot explain 25-33% loss, but
it is a genuine tearing source and it belongs in the record.

---

## 5. What I changed, and why not the four things the brief offered

**Data path: nothing.** I changed no Go, no CP code, no daemon argument.

**Added:** `infra/scripts/verify-shared-volume-append.sh`, a read-only host diagnostic with four
subcommands (`inventory`, `topology`, `wire`, `host-control`). It exists because the question
"does the daemon apply the flag" was argued from source for two campaigns and is answerable in
thirty seconds on hardware. It does not restart, replace or reconfigure anything; `wire` observes
via a bpftrace tracepoint rather than ptrace, so it does not even stop the daemon. `host-control`
reproduces campaign row 1 with the completion check the earlier harness lacked (a writer that did
not print `done` invalidates the trial instead of reading as data loss).

Why each offered fix is refused:

| Offered fix | Verdict |
|---|---|
| **virtiofsd patch we carry** | A fork that changes nothing. The behaviour is already there, in both versions, provably in the shipped binaries. Carrying a fork costs a build, a checksum, a capability version and a rollout for zero behaviour change. |
| **Build flag** | None exists. `RWF_APPEND` is unconditional in `write()`; `main.rs` has no switch. The only related switch is `--writeback`, which *disables* it, and is not set. |
| **Version bump** | 1.10.0 to 1.13.2 does not touch this code; the two `is_append` lines are identical. `allen-metal` is already on 1.13.2 and shows the defect row. Bumping `jang` to 1.13.2 is still worth doing for fleet uniformity, but it is not this fix and must not be credited as one. |
| **Daemon arguments** | The current set is already the best available for append. `--cache never` gives `FOPEN_DIRECT_IO` and zero guest attr timeouts. `--writeback` would move the offset decision into the guest kernel and strip `O_APPEND` at open, i.e. it would create exactly the bug the brief thought we had; upstream's own comment in `open_inode` says it "breaks atomicity". The script refuses a Shared-Volume daemon that carries it. |

---

## 6. The proof I want run

All rows are the coordinator's. Nothing below restarts a daemon or creates a sandbox except W3/W4,
which need sandboxes that already exist. Harness for the guest rows: the `append` and `rwf` modes
from `PLAN-APPEND.md` section 8.1, 200 lines per writer, two trials each, both reported, a trial
invalid unless both writers print `done`.

| row | where | what to run | prediction if this report is right | what it decides |
|---|---|---|---|---|
| **W1** | both hosts | `verify-shared-volume-append.sh inventory` | version + `pwritev2` import + `--cache never`, no `--writeback` | confirms the deployed daemons match what I read |
| **W2** | both hosts | `verify-shared-volume-append.sh topology` | every export shares the JuiceFS superblock | same-host appends are covered by one host inode lock |
| **W3** | one host, one attachment | `verify-shared-volume-append.sh wire <vatt-id> 60` while a guest runs `for i in $(seq 200); do echo A-$i >> /mnt/<vol>/f; done` | **`@flags[16]` (RWF_APPEND) nonzero, `@flags[0]` zero** | **the decisive row.** If `@flags[0]` dominates, I am wrong and the flag really is being lost; the offsets histogram then shows the guest's stale offsets. |
| **W3b** | same, same guest | rerun W3 while the guest uses the `rwf` mode instead | **`@flags[0]` only, no `@flags[16]`** | proves control row 3 exercised the non-append branch, as section 3 claims |
| **W4** | one host, two co-located sandboxes on one volume | row 4 again, with `sandboxes.host_id` read from the rig DB to *prove* co-location, and both `done` checked | **400/400, both trials** | settles the contradiction between the two campaigns. If it loses with co-location proven and `@flags[16]` confirmed by W3, the host kernel's `i_size` is moving backwards and the bug is in JuiceFS's GETATTR length, not in virtiofsd. |
| **W5** | two hosts | row 2 again (two host shells, two hosts, `rwf`), two trials | **lossy and torn** | row 2 as recorded (400/400) contradicts section 2.1's mechanism. If it really is clean, JuiceFS serialises `RWF_APPEND` fleet-wide and the cross-host story must be rewritten. |
| **W6** | one host | `verify-shared-volume-append.sh host-control <dir on the JuiceFS mount>` | both modes 400/400 | the local control, with the completion check |

Acceptance: **a change is credited only with the rows it moves.** I am claiming no rows move,
because I changed nothing in the data path. If W3 comes back `@flags[0]`, this report is wrong at
its root and the brief's fix becomes live again; W3 is cheap and should be run first.

Note for the matrix: **`PLAN-APPEND.md` row R11 is not runnable as written.** It proposes reading
the write flags out of `virtiofsd --log-level debug`. The daemon's request log
(`src/server.rs handle_message`) prints `opcode`, `inode`, `unique` and `pid` only, never
`write_flags` or `flags`, and it would need a daemon restart to enable. W3 replaces it and costs
no restart.

---

## 7. Adversarial: the strongest case that this report is the mistake

**The case.**

1. *You refuted a measurement with source reading, which is the exact error you accuse the prior
   analysis of.* PLAN-APPEND section 2.2 said "source says case B should be 400/400; hardware says
   24-30% loss", and concluded there was an unlocated defect. You have now said the same thing and
   concluded there is no defect. Hardware beat source last time.
2. *Your kernel claim rests on a function you never saw execute.* `fuse_write_flags` is upstream
   Linux; the guests run an **Ubuntu 7.0.0-29** kernel with a distro patch series you did not read,
   in a **Cloud Hypervisor virtio-fs transport** you did not read. A vendor patch, or the virtio-fs
   queue framing, could zero or truncate that field, and then the flag really is lost and the brief
   is right.
3. *Your binary evidence proves plumbing, not policy.* You showed the flags register reaches
   `pwritev2`. You never located the `is_append` test in the stripped binary; you gave up on it.
   The value in that register could be constant zero for reasons you did not rule out.
4. *You leaned on a RIG.md line to break a tie.* "400/400 lines" from the previous campaign is one
   sentence in a summary, written by the same process that produced the row you are calling wrong.
   Using it as a tiebreak is cherry-picking whichever measurement agrees with you.
5. *You shipped a diagnostic instead of a fix, on a lane whose job was to fix a defect.* If W3
   confirms you, the tenant in the bug report still loses 33% of their appends and Lane J delivered
   a shell script.

**The answer.**

1. This is the right worry and it is why section 6 leads with W3 rather than with a conclusion. But
   the asymmetry matters: PLAN-APPEND had one measurement that contradicted source. I have a
   measurement that contradicts source (row 4) **and** a measurement of the same cell that agrees
   with source (RIG.md's 400/400) **and** a measurement whose interpretation is provably wrong
   (row 3) **and** a measurement that contradicts the accepted cross-host mechanism (row 2). When
   four measurements disagree with each other, the source reading is what tells you which of them
   to re-run first. I am not asking anyone to believe the source over the hardware; I am asking for
   one cheap row that reads the syscall directly, which nobody has ever run.
2. Fair, and W3 is precisely the row that closes it without any reading of Ubuntu's patch series or
   CH's framing, because it observes the syscall the daemon actually issues. If a distro patch or
   the transport zeroes `flags`, `@flags[0]` shows it and I am refuted by the same command that
   would have confirmed me. I would rather be refuted by a tracepoint than argue about patch
   series.
3. Correct, and I have stated it as a limit rather than dressed it up. What the disassembly does
   establish is that `oslib` does not drop the flag, which was the specific open question handed to
   me ("start there"), and that no Ubuntu build removed the `pwritev2` call. The policy half is
   exactly what W3 measures. I would rather hand back an honest gap with a 30-second test than
   guess at the remaining inline chain.
4. I use it as a reason to re-run, not as proof. Section 3 says the two campaigns disagree and W4
   exists to settle it with co-location proven from the database, which neither campaign did.
5. The brief's item 5 explicitly allows handing back with source evidence, and that is the honest
   outcome here: the named defect is not real, and the residual real defect (cross-host unguarded
   append) is not fixable in virtiofsd at any price, because `RWF_APPEND` is a per-host-inode
   primitive and the two writers are on two host inodes. The only thing that closes it is a
   metadata-engine range reservation in a JuiceFS fork, costed and recommended against in
   PLAN-APPEND section 4.2, and I agree with that recommendation: a metadata transaction before
   every append, plus NUL holes on crash, is a worse failure shape for the single-writer log that
   is the overwhelming majority of appends. What tenants should get instead is lock forwarding
   (PLAN-APPEND section 5), which is a different lane's fork and a real fix for the guarded case.
   Shipping a fork that changes no behaviour, to fix a defect that is not there, would have been
   the worse outcome.

**One more against myself, on the fix I did not make:** if W4 shows same-host loss *with*
`@flags[16]` confirmed, then the host kernel's cached size for the JuiceFS inode is moving
backwards, and the fix would live in the Platinum JuiceFS fork's `GetAttr`/`UpdateLength`, not in
virtiofsd. I would want that lane opened rather than patched blind, because rolling a storage
engine's attribute path on a hypothesis is how you turn a 25% append loss into a 100% length
corruption.

---

## 8. Files

| Path | Change |
|---|---|
| `infra/scripts/verify-shared-volume-append.sh` | new; read-only host diagnostic (`inventory`, `topology`, `wire`, `host-control`) |
| `REPORT-J.md` | this report |

Nothing under `hosts/`, `apps/` or `docs/` was touched. `GOOS=linux GOARCH=amd64 go build ./...`
and `go vet ./...` pass in `hosts/host-agent`.
