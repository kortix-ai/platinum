"""Snapshots, restore, clone and fork, deep (docs/snapshots.md): response and error contracts,
restore rolls the whole disk back (a checksummed matrix of big/odd/unicode/empty/exec/symlink
files, deleted files return, later files vanish) and stays rolled back across stop->start, restore
and clone pick the named snapshot or the latest, N parallel forks each carry the parent's bytes and
then diverge independently while the parent runs untouched, a fork is a cold boot (no processes),
and the scrub flags keep secrets out of what a clone boots from."""
from __future__ import annotations

import time

import gutil as g
from checks_deep_template import NOPE_SBX, err_ok, raise_bad, seed_matrix, verify_matrix
from core import Fail, check, clock


def snap(ctx, sid, body=None):
    """POST /snapshot and wait until it is listed; returns (id, answer)."""
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", body or {}, timeout=240)
    sid_ = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 202) or not str(sid_).startswith("snap_"):
        raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
    g.until(lambda: sid_ in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {sid_} listed")
    ctx.time("snapshot_to_listed", (clock() - t0) * 1000)
    return sid_, b


def restore(ctx, sid, snap_id=None):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore", {"snapshot_id": snap_id} if snap_id else {}, timeout=240)
    if code not in (200, 202) or (snap_id and (b or {}).get("snapshot_id") != snap_id):
        raise Fail(f"restore {snap_id or '(latest)'} -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=600)
    g.until(lambda: ctx.exec(sid, "echo up", check_rc=False)[1] == 0, 60, 2, "the restored guest answering")
    ctx.time("restore_to_running", (clock() - t0) * 1000)
    return b


def child(ctx, b, what):
    cid = (b or {}).get("id") if isinstance(b, dict) else None
    if not cid:
        raise Fail(f"{what} answered no id: {str(b)[:160]}")
    ctx.sandboxes.append(cid)
    ctx.created += 1
    return cid


@check("snapshot.deep.contract_and_errors", "snapshot", cost="heavy")
def contract_and_errors(ctx):
    """Snapshot answer (id snap_*, sandbox_id, size_bytes), list (newest first, ids), and the error
    contract: unknown sandbox 404 on all seven routes, unknown snapshot 404 for clone/delete and
    4xx for restore, a stopped sandbox refuses snapshot and fork (409 sandbox_not_running), a
    deleted snapshot cannot be cloned — never a 5xx."""
    bad = []
    sid, _ = ctx.create()
    s1, b = snap(ctx, sid)
    if (b or {}).get("sandbox_id") != sid:
        bad.append(f"snapshot answer sandbox_id={(b or {}).get('sandbox_id')}")
    if "size_bytes" in (b or {}) and not isinstance(b["size_bytes"], int):
        bad.append(f"size_bytes={b['size_bytes']!r}")
    time.sleep(6)  # one snapshot per sandbox per 5 s
    s2, _ = snap(ctx, sid)
    code, rows, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")
    ids = [r.get("id") for r in rows] if isinstance(rows, list) else []
    if code != 200 or ids[:2] != [s2, s1]:
        bad.append(f"list not newest-first or missing ids: {code} {ids[:4]}")
    for m, p, body in [("POST", f"/v1/sandboxes/{NOPE_SBX}/snapshot", {}), ("GET", f"/v1/sandboxes/{NOPE_SBX}/snapshots", None),
                       ("DELETE", f"/v1/sandboxes/{NOPE_SBX}/snapshots/{s1}", None), ("POST", f"/v1/sandboxes/{NOPE_SBX}/restore", {}),
                       ("POST", f"/v1/sandboxes/{NOPE_SBX}/clone", {}), ("POST", f"/v1/sandboxes/{NOPE_SBX}/fork", {})]:
        code, b, _ = ctx.req(m, p, body, retry_503=False)
        err_ok(bad, f"{m} {p.replace(NOPE_SBX, '<unknown sbx>')}", code, b, {404})
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/snap_01JZZZZZZZZZZZZZZZZZZZZZZZ", retry_503=False)
    err_ok(bad, "DELETE an unknown snapshot", code, b, {404})
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {"snapshot_id": "snap_01JZZZZZZZZZZZZZZZZZZZZZZZ"}, retry_503=False)
    err_ok(bad, "clone an unknown snapshot", code, b, {404})
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore", {"snapshot_id": "snap_01JZZZZZZZZZZZZZZZZZZZZZZZ"}, retry_503=False)
    err_ok(bad, "restore an unknown snapshot", code, b, {400, 404, 409})
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore", {"snapshot_id": 42}, retry_503=False)
    err_ok(bad, "restore with a numeric snapshot_id", code, b, {400})
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{s1}")
    if code != 200 or (b or {}).get("deleted") is not True:
        bad.append(f"DELETE snapshot -> {code}: {str(b)[:120]}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {"snapshot_id": s1}, retry_503=False)
    err_ok(bad, "clone a deleted snapshot", code, b, {404})
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{s1}", retry_503=False)
    err_ok(bad, "DELETE a snapshot twice", code, b, {404})
    g.stop(ctx, sid)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, retry_503=False)
    err_ok(bad, "snapshot a stopped sandbox", code, b, {409}, {"sandbox_not_running"})
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, retry_503=False)
    err_ok(bad, "fork a stopped sandbox", code, b, {409}, {"sandbox_not_running"})
    raise_bad(bad)


@check("snapshot.deep.restore_integrity_matrix", "snapshot", cost="heavy")
def restore_matrix(ctx):
    """Seed the checksummed matrix (32 MB random, odd size, unicode + spaces, empty, exec bit,
    symlink), snapshot, then delete/modify/add/repoint; restore (no id = latest): every checksum,
    mode and link is back, the later file is gone; the rollback survives stop -> start."""
    sid, _ = ctx.create()
    seed_matrix(ctx, sid)
    snap(ctx, sid)
    ctx.exec(sid, "cd /root/giga-m && rm -f 'ünï/文件/ユニコード.txt' && head -c 1M /dev/urandom > big.bin && chmod 600 exec.sh "
                  "&& ln -sfn empty link && echo LATE > late.txt && sync")
    out, rc, _ = ctx.exec(sid, "cd /root/giga-m && sha256sum -c --quiet /root/giga-m.sha", check_rc=False)
    if rc == 0:
        raise Fail("the mutation did not change the matrix (test is not testing anything)")
    restore(ctx, sid)
    verify_matrix(ctx, sid, what="the restored matrix")
    if ctx.exec(sid, "test -e /root/giga-m/late.txt && echo LATE || echo gone")[0].strip() != "gone":
        raise Fail("a file created after the snapshot survived the restore")
    g.stop(ctx, sid)
    g.start(ctx, sid)
    verify_matrix(ctx, sid, what="the restored matrix after stop->start")


@check("snapshot.deep.restore_and_clone_pick_named_or_latest", "snapshot", cost="heavy")
def named_or_latest(ctx):
    """Two snapshots (gen=1, gen=2): restore A -> gen 1, restore B -> gen 2, restore without an id
    -> the latest (2); clone A -> a new sandbox at gen 1 that does not see later parent writes;
    clone without an id -> the latest."""
    sid, _ = ctx.create()
    ctx.exec(sid, "echo 1 > /root/gen && sync")
    a, _ = snap(ctx, sid)
    time.sleep(6)
    ctx.exec(sid, "echo 2 > /root/gen && sync")
    b, _ = snap(ctx, sid)
    gen = lambda s: ctx.exec(s, "cat /root/gen")[0].strip()  # noqa: E731
    bad = []
    restore(ctx, sid, a)
    if gen(sid) != "1":
        bad.append(f"restore A gave gen {gen(sid)}")
    restore(ctx, sid, b)
    if gen(sid) != "2":
        bad.append(f"restore B gave gen {gen(sid)}")
    ctx.exec(sid, "echo 3 > /root/gen && sync")
    restore(ctx, sid)
    if gen(sid) != "2":
        bad.append(f"restore without an id gave gen {gen(sid)}, not the latest snapshot's 2")
    t0 = clock()
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {"snapshot_id": a}, timeout=240)
    if code not in (200, 201, 202):
        raise Fail(f"clone A -> {code}: {str(r)[:160]}")
    ca = child(ctx, r, "clone")
    if ca == sid or (r or {}).get("snapshot_id") != a:
        bad.append(f"clone answer: {str(r)[:160]}")
    ctx.wait_state(ca, {"running"}, timeout=300)
    ctx.time("clone_to_running", (clock() - t0) * 1000)
    ctx.exec(sid, "echo parent-after > /root/after && sync")
    if gen(ca) != "1":
        bad.append(f"clone of A has gen {gen(ca)}")
    if ctx.exec(ca, "test -e /root/after && echo SEEN || echo no")[0].strip() != "no":
        bad.append("the clone sees a file the parent wrote after cloning")
    ctx.delete(ca)
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {}, timeout=240)
    if code not in (200, 201, 202):
        raise Fail(f"clone (latest) -> {code}: {str(r)[:160]}")
    cl = child(ctx, r, "clone")
    ctx.wait_state(cl, {"running"}, timeout=300)
    if (r or {}).get("snapshot_id") != b or gen(cl) != "2":
        bad.append(f"clone without an id used {(r or {}).get('snapshot_id')} (gen {gen(cl)}), not the latest {b}")
    raise_bad(bad)


@check("snapshot.deep.parallel_forks_diverge", "snapshot", cost="heavy")
def forks_diverge(ctx):
    """3 forks requested at once: each is a new running sandbox with the parent's checksummed
    matrix; each then writes its own marker and none sees another's; the parent keeps running,
    sees none of them, and its own later write reaches no fork."""
    n = 3
    sid, _ = ctx.create()
    ctx.reserve(n)
    seed_matrix(ctx, sid, mb=16)

    def fork(i):
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=300)
        return code, b, (clock() - t0) * 1000
    res = g.parallel(n, fork)
    kids, bad = [], []
    for code, b, ms in res:
        if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
            bad.append(f"fork -> {code}: {str(b)[:120]}")
            continue
        kids.append(child(ctx, b, "fork"))
        ctx.time("fork_answer", ms)
    raise_bad(bad)
    if len(set(kids)) != n or sid in kids:
        raise Fail(f"forks share ids: parent {sid}, forks {kids}")
    t0 = clock()
    for k in kids:
        ctx.wait_state(k, {"running"}, timeout=300)
    ctx.time("forks_all_running", (clock() - t0) * 1000)
    if g.state_of(ctx, sid) != "running":
        raise Fail(f"the parent is {g.state_of(ctx, sid)} after forking")
    for i, k in enumerate(kids):
        verify_matrix(ctx, k, what=f"fork {i}'s copy of the matrix")
        ctx.exec(k, f"echo fork-{i} > /root/giga-m/mine-{i} && sync")
    ctx.exec(sid, "echo parent > /root/giga-m/parent-after && sync")
    for i, k in enumerate(kids):
        seen = ctx.exec(k, "ls /root/giga-m | grep -E '^(mine-|parent-after)' | sort | tr '\\n' ' '")[0].split()
        if seen != [f"mine-{i}"]:
            bad.append(f"fork {i} sees {seen}, wanted only its own marker")
    seen = ctx.exec(sid, "ls /root/giga-m | grep -E '^mine-' | tr '\\n' ' '")[0].split()
    if seen:
        bad.append(f"the parent sees fork markers {seen}")
    verify_matrix(ctx, sid, what="the parent's matrix after forking")
    raise_bad(bad)


@check("snapshot.deep.fork_is_a_cold_boot", "snapshot", cost="heavy")
def fork_cold(ctx):
    """A fork boots from disk alone: a process running in the parent is not running in the fork,
    while the parent's process keeps running (docs: 'It does not carry memory or processes')."""
    sid, _ = ctx.create()
    ctx.exec(sid, "setsid sleep 7777 </dev/null >/dev/null 2>&1 & sleep 1; echo disk-mark > /root/disk-mark && sync")
    if "7777" not in ctx.exec(sid, "ps -eo args 2>/dev/null || cat /proc/[0-9]*/cmdline | tr '\\0' ' '", check_rc=False)[0]:
        raise Fail("could not start the sentinel process in the parent")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=300)
    if code not in (200, 201, 202):
        raise Fail(f"fork -> {code}: {str(b)[:160]}")
    k = child(ctx, b, "fork")
    ctx.wait_state(k, {"running"}, timeout=300)
    if ctx.exec(k, "cat /root/disk-mark")[0].strip() != "disk-mark":
        raise Fail("the fork lacks the parent's disk")
    procs = ctx.exec(k, "ps -eo args 2>/dev/null || cat /proc/[0-9]*/cmdline | tr '\\0' ' '", check_rc=False)[0]
    if "7777" in procs:
        raise Fail("the fork carries the parent's running process (docs promise a cold boot)")
    if "7777" not in ctx.exec(sid, "ps -eo args 2>/dev/null || cat /proc/[0-9]*/cmdline | tr '\\0' ' '", check_rc=False)[0]:
        raise Fail("forking killed the parent's process")


@check("snapshot.deep.scrub_flags_keep_secrets_out_of_clones", "snapshot", cost="heavy")
def scrub(ctx):
    """snapshot {clear_tmp, clear_ssh_keys, scrub_env:[GIGA_SCRUB]} -> clone from it: the clone's
    /tmp marker, ~/.ssh keys (authorized and private) and the create-time env secret are on no file
    of its disk (docs: the flags 'wipe secrets before a snapshot goes into a clone'), while ordinary
    files stay."""
    secret = f"giga-scrub-{int(time.time())}"
    sid, _ = ctx.create(env={"GIGA_SCRUB": secret, "GIGA_KEEP": "keep-me"})
    ctx.exec(sid, "mkdir -p /root/.ssh && echo FAKE-PRIVATE-KEY > /root/.ssh/id_ed25519 && chmod 600 /root/.ssh/id_ed25519 "
                  "&& echo 'ssh-ed25519 AAAA giga' > /root/.ssh/authorized_keys "
                  "&& echo tmp-mark > /tmp/giga-tmp-mark && echo ordinary > /root/ordinary && sync")
    where = ctx.exec(sid, f"grep -rls '{secret}' /etc /root /home 2>/dev/null | head -5", check_rc=False)[0].split()
    body = {"clear_tmp": True, "clear_ssh_keys": True, "scrub_env": ["GIGA_SCRUB"]}
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", body, timeout=240)
    if isinstance(b, dict) and (b.get("code") == "scrub_unsupported_agent" or "template was built with an agent" in str(b)):
        # The platform refused rather than leak (#1619), which is the safe answer, but the
        # feature is still unusable on this target until its template carries the new agent.
        raise Fail(f"scrub refused for this target's template ({code} {b.get('code') or 'no code'}): the template predates "
                   f"the agent that can scrub; rebuild the target template to clear this. Answer: {str(b)[:200]}")
    if code >= 500:
        raise Fail(f"snapshot with scrub flags -> {code} (a refusal must be a 4xx/503 with a code, not 500): {str(b)[:200]}")
    if code not in (200, 202) or not str((b or {}).get("id", "")).startswith("snap_"):
        raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
    s = b["id"]
    g.until(lambda: s in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {s} listed")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {"snapshot_id": s}, timeout=240)
    if code not in (200, 201, 202):
        raise Fail(f"clone -> {code}: {str(b)[:160]}")
    k = child(ctx, b, "clone")
    ctx.wait_state(k, {"running"}, timeout=300)
    out = ctx.exec(k, f"cat /root/ordinary; test -e /tmp/giga-tmp-mark && echo TMP-LEFT; test -e /root/.ssh/id_ed25519 && echo KEY-LEFT; "
                      f"test -s /root/.ssh/authorized_keys && echo AUTH-LEFT; "
                      f"grep -rls '{secret}' /etc /root /home 2>/dev/null | head -5", check_rc=False)[0]
    bad = []
    if "ordinary" not in out:
        bad.append("the clone lost an ordinary file")
    if "TMP-LEFT" in out:
        bad.append("clear_tmp: /tmp marker survived into the clone")
    if "AUTH-LEFT" in out:
        bad.append("clear_ssh_keys: ~/.ssh/authorized_keys survived into the clone")
    if "KEY-LEFT" in out:
        bad.append("clear_ssh_keys: the private key ~/.ssh/id_ed25519 survived into the clone (only authorized_keys is cleared)")
    leaks = [ln for ln in out.splitlines() if ln.startswith("/")]
    if leaks:
        bad.append(f"scrub_env: the secret is still on the clone's disk in {leaks}")
    if not where:
        ctx.note("the env secret was never on the parent's disk (env lives off-disk); scrub_env disk check is vacuous")
    if secret in ctx.exec(k, "printenv GIGA_SCRUB", check_rc=False)[0]:
        ctx.note("the clone's exec env still carries GIGA_SCRUB (re-injected from the parent's row, not from the snapshot)")
    raise_bad(bad)
