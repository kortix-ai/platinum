"""A create from a user snapshot of a burst RAM sandbox restores the snapshot's warm image, and the restore holds
exactly the snapshot's disk (flags.snapshot_warm_capture; host-agent snapshot_warm.go warmCaptureRam; api/sandboxes.ts
copyRamMb on the snapshot command).

A burst RAM sandbox (org override sandboxBurstRamMb) asked for ASK_MB and runs a guest of BURST_MB; its snapshot
records BURST_MB, but every create from the snapshot boots at ASK_MB (diskCopyRam). A warm image restores only at the
RAM it was captured at, so it must be captured at ASK_MB: captured at the snapshot's BURST_MB, every create from it
misses and cold-boots (prod us-east 2026-12-24: 20 of 20 creates from snapshots cold-booted).

snapshot.warm_restore_burst_ram (heavy, serial, the operator key, off production) builds a stateful template at 1 vCPU
/ ASK_MB, grants its own org BURST_MB of burst RAM and turns the flag on, then creates from the template until a create
lands as a burst guest. That source writes a marker and a random file, starts a process, and is snapshotted; then it
changes both files. RESTORES creates from the snapshot must each run at ASK_MB (MemTotal, no burst_ram_mb), read the
marker and the file exactly as the snapshot held them, have no file written after it and no process of the source,
take a write, and be warm: the restores of one image resume one kernel, so they share a boot id that is not the
source's (two cold boots never do). And each restore's page cache must agree with its disk: the files its boot read
(pt-init, the agent, /etc's passwd, group and ld.so.cache) and the inodes of /etc, /root, /sbin and /usr/local/bin
(names, sizes, times: what the builder's boot wrote, held in the image's dentry and inode caches) read the same through
the caches the image brought and, after `sync; echo 3 > /proc/sys/vm/drop_caches`, from its disk; and its kernel log
holds no ext4 error (a cache paired with another disk's metadata trips one). With host access the capture's own line
must say it booted at ASK_MB, and every restore must have logged its warm restore. The flag, the grant and the template
are put back or removed whatever happens (the grant as read before the check, its undo retried).

Skips (nothing to see, nothing changed): production; no operator key; a host agent that boots a disk copy at the
snapshot's RAM (before metadata.diskCloneRamV: no create from the snapshot boots at the ask); an org whose burst RAM
is scoped to its default template (sandboxBurstRamDefaultTemplateOnly: the check's template would never burst).
"""
import os
import re
import time

import checks_sandbox_burst_ram as burst
import checks_snapshot_warm as w
import gutil as g
from checks_deep_template import BASE_IMAGE, create_bare, drop_template, wait_template
from core import Fail, Skip, check, clock, request_pause

FIELD = "sandboxBurstRamMb"
ASK_MB = 512
# config.ts SANDBOX_BURST_RAM_MB_MIN, and under the warm builder's 4096 MiB cap (snapshot_warm.go warmCaptureMaxRamMb):
# without the change the image is captured at it and then refused by every create, rather than skipped.
BURST_MB = 2048
SETTLE_S = 45     # app_config refreshes every 20 s on every control-plane node; hosts read it every 5 s
BAKE_WAIT_S = 600  # the plain capture, then the one at BURST_MB, each on the placed host
POLL_S = 45
MAX_CREATES = 12
BIG = "/root/warm-burst.bin"
BOOT_READ = ("/sbin/pt-init", "/usr/local/bin/invm-agent", "/etc/passwd", "/etc/group", "/etc/ld.so.cache")
_sleep = time.sleep  # a seam for the offline run (test_snapshot_warm_burst.py)

SCOPE = "sandboxBurstRamDefaultTemplateOnly"
META_DIRS = ("/etc", "/root", "/sbin", "/usr/local/bin")
# The files the guest's boot read and the inodes of META_DIRS, hashed through its page, dentry and inode caches, then
# from its disk once the clean caches are dropped; then the kernel log's ext4 errors.
_BOOT_FILES = " ".join(BOOT_READ)
_META_DIRS = " ".join(META_DIRS)
COHERENCE = (f"h() {{ for f in {_BOOT_FILES}; do [ -f \"$f\" ] && cat \"$f\"; done | sha256sum | cut -c1-64; }}; "
             f"m() {{ ls -la --full-time {_META_DIRS} 2>/dev/null | sha256sum | cut -c1-64; }}; "
             f"printf 'cached=%s\\n' \"$(h)\"; printf 'metac=%s\\n' \"$(m)\"; "
             f"printf 'bigc=%s\\n' \"$(sha256sum {BIG} | cut -c1-64)\"; "
             "sync && echo 3 > /proc/sys/vm/drop_caches && "
             f"printf 'disk=%s\\n' \"$(h)\" && printf 'metad=%s\\n' \"$(m)\" && "
             f"printf 'bigd=%s\\n' \"$(sha256sum {BIG} | cut -c1-64)\"; "
             "printf 'ext4err=%s\\n' \"$(dmesg 2>/dev/null | grep -c 'EXT4-fs error')\"; "
             "printf 'mem=%s\\n' \"$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)\"")
CAPTURE_RAM = re.compile(r"snapshot-warm capture \S+ TOTAL=\d+ms .*\bram=(\d+)MiB")


def parse_coherence(out):
    d = {}
    for line in (out or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return {k: d.get(k, "") for k in ("cached", "metac", "bigc", "disk", "metad", "bigd", "ext4err", "mem")}


def coherence_verdict(big_sha, coh, burst=None):
    """What is wrong with one restore's coherence probe (parse_coherence) and its API row's burst_ram_mb, or None."""
    if not coh["cached"] or coh["cached"] != coh["disk"]:
        return (f"the files its boot read hash {coh['cached'] or '(nothing)'} through its page cache and "
                f"{coh['disk'] or '(nothing)'} from its disk: the image's page cache is not its disk's")
    if not coh["metac"] or coh["metac"] != coh["metad"]:
        return (f"{' '.join(META_DIRS)} list {coh['metac'] or '(nothing)'} through its inode cache and "
                f"{coh['metad'] or '(nothing)'} from its disk: the image's caches are not its disk's")
    if coh["ext4err"] != "0":
        return f"its kernel log holds {coh['ext4err'] or 'unreadable'} ext4 error(s): its caches and its disk disagree"
    if coh["bigc"] != big_sha or coh["bigd"] != big_sha:
        return f"{BIG} hashes {coh['bigc']} / {coh['bigd']} (cached / disk), the snapshot held {big_sha}"
    try:
        mem = int(coh["mem"])
    except ValueError:
        return f"MemTotal read {coh['mem']!r}"
    if mem > max(ASK_MB * 1.1, ASK_MB + 128):
        return f"MemTotal {mem} MiB: a create from the snapshot boots at the {ASK_MB} MB its source asked for"
    if burst not in (None, 0):
        return f"the API answers burst_ram_mb {burst!r}: a disk copy has none"
    return None


def _burst(sb):
    for k in ("burst_ram_mb", "burstRamMb"):
        if isinstance(sb, dict) and k in sb:
            return sb[k]
    return None


def _is_prod(ctx):
    host = str(ctx.t.api).split("://")[-1].split("/")[0]
    return ctx.t.name.startswith("prod") or host == "api.platinum.dev" or host.endswith(".api.platinum.dev")


def _org_entry(ctx, admin, org):
    """This org's limits.org_overrides entry as stored ({} when none)."""
    code, cfg, _ = ctx.req("GET", "/internal/admin/config.json", timeout=30, retry_503=False,
                           headers={"Authorization": f"Bearer {admin}"})
    rows = (cfg or {}).get("config") if isinstance(cfg, dict) else None
    if code != 200 or not isinstance(rows, list):
        raise Fail(f"GET /internal/admin/config.json -> {code}: {str(cfg)[:160]}")
    value = {r.get("key"): r.get("value") for r in rows if isinstance(r, dict)}
    entry = (value.get("limits.org_overrides") or {}).get(org)
    return entry if isinstance(entry, dict) else {}


def _grant(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


def _burst_source(ctx, name):
    """(sandbox id, creates) of the first create of `name` that lands as a BURST_MB guest, creating and deleting until
    BAKE_WAIT_S or MAX_CREATES (a create on a host without the capture at BURST_MB yet lands at its ask)."""
    deadline, tries = clock() + BAKE_WAIT_S, 0
    while True:
        tries += 1
        sid, made = create_bare(ctx, name)
        if made.get("state") != "running" or made.get("wait_timed_out"):
            ctx.wait_state(sid, {"running"}, timeout=180)
        code, sb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        if code == 200 and _burst(sb) == BURST_MB:
            return sid, tries
        ctx.delete(sid)
        if clock() > deadline or tries >= MAX_CREATES:
            raise Fail(f"no create of {name} landed as a {BURST_MB} MB burst guest in {tries} creates: "
                       "the template's capture at the grant's RAM was never restored")
        _sleep(POLL_S)


@check("snapshot.warm_restore_burst_ram", "snapshot", kind="correctness", cost="heavy", serial=True, needs=("fleet",))
def snapshot_warm_restore_burst_ram(ctx):
    """flags.snapshot_warm_capture on, a burst RAM source: creates from its snapshot restore the warm image (one shared
    boot id, not the source's) at the RAM the source asked for, read exactly the snapshot's files, and their page cache
    agrees with their disk. Flag, grant and template are put back or removed."""
    if _is_prod(ctx):
        raise Skip("production: the check never changes a flag or an org's setting there")
    admin = w._admin(ctx)
    if not admin:
        raise Skip(f"needs the operator key (meta.admin_key_file): {w.FLAG} is global and {FIELD} per org, both off")
    code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
    org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
    if not burst._hosts_boot_copies_at_ask(ctx, admin):
        raise Skip("a host agent boots a disk copy at its snapshot's RAM (no metadata.diskCloneRamV): roll the hosts")
    entry = _org_entry(ctx, admin, org)
    if entry.get(SCOPE) is True:
        raise Skip(f"the org's burst RAM is scoped to its default template ({SCOPE}): the check's template never bursts")
    old_grant = entry.get(FIELD) if isinstance(entry.get(FIELD), int) and not isinstance(entry.get(FIELD), bool) else None
    ctx.metric("burst_ram_old_grant", old_grant if old_grant is not None else "unset")
    # The undo exists before the PATCH: a PATCH that commits but whose answer is lost is still put back.
    undo = (lambda: _grant(ctx, admin, org, {"set": {FIELD: old_grant}})) if old_grant is not None \
        else (lambda: _grant(ctx, admin, org, {"unset": [FIELD]}))
    name = f"giga-warmburst-{ctx.run_id.lower()}"[:64]
    code, b, _ = ctx.req("POST", "/v1/templates/from-spec", {
        "name": name, "base_image": BASE_IMAGE, "entrypoint": "exec sleep 2147483647", "size_mb": 1024,
        "default_cpu": 1, "default_ram_mb": ASK_MB, "capture": "stateful", "capture_condition": {"cmd": "true", "timeoutSec": 120},
    }, timeout=120)
    tid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not tid:
        raise Fail(f"from-spec -> {code}: {str(b)[:200]}")
    granted, flag_old, flag_set, snap = False, None, False, None
    try:
        if wait_template(ctx, tid, 900) != "ready":
            raise Fail("the stateful template's build did not end ready")
        granted = True  # before the PATCH: a grant whose answer is lost is still put back
        _grant(ctx, admin, org, {"set": {FIELD: BURST_MB}})
        flag_set = True
        flag_old = w._flag(ctx, admin, True)
        ctx.metric("flag_old", flag_old if isinstance(flag_old, bool) else "unset")
        request_pause(ctx, SETTLE_S)
        since = time.time() - 2
        sid, tries = _burst_source(ctx, name)
        ctx.metric("burst_source_creates", tries)
        marker = f"warmburst-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > {w.FILE} && head -c 16777216 /dev/urandom > {BIG} && sync")
        ctx.exec(sid, f"setsid sleep {w.SLEEPER} </dev/null >/dev/null 2>&1 & echo started")
        src = w.parse_probe(ctx.exec(sid, w.PROBE, timeout_ms=30000)[0])
        big_sha = (ctx.exec(sid, f"sha256sum {BIG} | cut -c1-64", timeout_ms=30000)[0] or "").strip()
        if src["proc"] != "alive" or not src["boot"] or len(big_sha) != 64:
            raise Fail(f"the source's own probe reads {src} and {BIG} {big_sha!r}: nothing to compare a restore with")
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
        snap = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not snap:
            raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
        g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
        # After the snapshot: what no restore of it may see.
        ctx.exec(sid, f"echo after-{marker} >> {w.FILE} && echo after > {w.AFTER} && head -c 4096 /dev/urandom "
                      f"| dd of={BIG} conv=notrunc 2>/dev/null && sync")
        journal = w._await_capture(ctx, sid, snap, since)
        if journal is not None:
            m = CAPTURE_RAM.search(journal)
            if not m:
                raise Fail(f"{snap}: its capture line names no ram=: {journal.strip().splitlines()[-1][:300]}")
            ctx.metric("warm_capture_ram_mb", int(m.group(1)))
            if int(m.group(1)) != ASK_MB:
                raise Fail(f"{snap} was captured at {m.group(1)} MiB, not the {ASK_MB} MB its creates boot at")
        made, got = [], []
        for n in range(1, w.RESTORES + 1):
            nid = w._restore(ctx, snap, n)
            made.append(nid)
            got.append(w.parse_probe(ctx.exec(nid, w.PROBE, timeout_ms=30000)[0]))
            coh = parse_coherence(ctx.exec(nid, COHERENCE, timeout_ms=60000)[0])
            code, rb, _ = ctx.req("GET", f"/v1/sandboxes/{nid}", timeout=30)
            bad = coherence_verdict(big_sha, coh, _burst(rb) if code == 200 else None)
            if bad:
                raise Fail(f"restore #{n} ({nid}): {bad}")
        bad = w.verdict(src["boot"], marker, got)
        if bad:
            raise Fail(bad)
        journal = w._host_journal(ctx, sid, since, "snapshot-warm restore")
        if journal is None:
            ctx.note("no host journal: warm proven by the shared boot id only")
        else:
            logged = {m.group(1): int(m.group(2)) for m in w.RESTORE_LINE.finditer(journal)}
            missing = [nid for nid in made if nid not in logged]
            if missing:
                raise Fail(f"{missing} logged no warm restore on their host")
            for nid in made:
                ctx.time("warm_restore_host", logged[nid])
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
        if code != 200:
            raise Fail(f"DELETE /v1/sandboxes/snapshots/{snap} -> {code}: {str(b)[:160]}")
        snap = None
    finally:
        with ctx.cleanup_phase():
            # First: a teardown past the cleanup budget must not leave a global flag or a grant on.
            if flag_set:
                try:
                    w._put_back(ctx, admin, flag_old)
                except Exception as e:  # noqa: BLE001 - Fail, or the cleanup budget's Incomplete
                    ctx.note(f"{w.FLAG} was not put back ({e}); set it by hand")
            if granted:
                err = burst._undo_with_retry(undo)
                if err is not None:
                    ctx.note(f"{FIELD}={old_grant!r} for org {org} was not put back ({err}); set it by hand")
            if snap:
                try:
                    ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
                except Exception as e:  # noqa: BLE001
                    ctx.metric("snapshot_cleanup_failed", str(e)[:200])
        drop_template(ctx, tid)
    return {"restores": w.RESTORES, "boot_shared": True, "ask_mb": ASK_MB}
