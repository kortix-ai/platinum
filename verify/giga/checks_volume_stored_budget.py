"""An operator's reversible exact-volume stored-byte grant. Never runs on a platinum.dev environment."""
from __future__ import annotations

import os
import time
import uuid
from urllib.parse import urlsplit

import gutil
from checks_deep_account import mutating
from core import Fail, Skip, check


@check("volume.stored_budget.exact_grant", "volume", kind="correctness", cost="light")
def exact_grant(ctx):
    """An admin grants one owned block volume a higher stored cap; normal GET reads it back,
    another volume, size and retention stay unchanged, and unset restores the original cap.
    Runs only on an org the target gives it (meta.stored_budget_isolated_org): a local stack's
    admin org, or a disposable target such as the bench's load lane that also holds its own
    operator token (meta.admin_key_file); never a platinum.dev environment, and never over an
    existing grant. Optional metadata supplies owned local fixtures when no volume gateway runs;
    otherwise the check creates and cleans up its own pair."""
    with gutil.VOLUME_LOCK:
        _exact_grant(ctx)


def _operator_key(ctx):
    """The target's operator token (meta.admin_key_file), or None."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _exact_grant(ctx):
    mutating(ctx)
    host = (urlsplit(ctx.t.api).hostname or "").lower().rstrip(".")
    local = host in ("localhost", "127.0.0.1", "::1")
    isolated_org = ctx.t.meta.get("stored_budget_isolated_org")
    if not isolated_org:
        raise Skip("grant eval requires explicit isolated local organization ownership")
    # Off a local stack, only a disposable target that names the org it gives this check (the bench's
    # load lane, whose release gate must prove the feature) and holds its own operator token. Never a
    # platinum.dev environment: Production, Staging and Development orgs are shared with operators.
    operator = None
    if not local:
        if host == "platinum.dev" or host.endswith(".platinum.dev"):
            raise Skip("grant eval requires an exclusively owned isolated local organization")
        operator = _operator_key(ctx)
        if not operator:
            raise Skip("grant eval off a local stack needs the target's operator token (meta.admin_key_file)")

    def admin_req(method, path, body=None):
        if operator:
            return ctx.req(method, path, body, headers={"Authorization": f"Bearer {operator}"})
        return ctx.req(method, path, body)

    code, me, _ = ctx.req("GET", "/v1/me")
    if code != 200 or not isinstance(me, dict):
        raise Fail(f"identity -> {code}")
    if not operator and me.get("role") != "admin":
        raise Skip("exact-volume recovery grant needs a platform admin; org credentials cannot enable it")
    org = me["orgId"]
    if org != isolated_org:
        raise Skip("authenticated org is not the exclusively owned local fixture org")
    admin = f"/internal/admin/org-overrides/{org}"
    code, state, _ = admin_req("GET", f"/internal/admin/orgs/{org}/volume-limits")
    if code != 200:
        raise Fail(f"read existing override -> {code}")
    code, config, _ = admin_req("GET", "/internal/admin/config.json")
    if code != 200:
        raise Fail(f"read stored grants -> {code}")
    settings = [row for row in config.get("config", []) if row.get("key") == "limits.org_overrides"]
    if len(settings) != 1:
        raise Fail("admin config omitted organization overrides")
    if (settings[0].get("value", {}).get(org) or {}).get("volStoredBudget") is not None:
        raise Skip("an operator recovery grant already exists; the check will not replace it")
    owned = []
    applied = False
    try:
        ids = []
        for field in ("stored_budget_volume_id", "stored_budget_sibling_id"):
            vid = ctx.t.meta.get(field)
            if not vid:
                code, made, _ = ctx.req("POST", "/v1/volumes", {"name": f"pdev-stored-budget-{uuid.uuid4().hex[:8]}", "type": "block"})
                if code != 201:
                    raise Fail(f"create owned volume -> {code}")
                vid = made["id"]
                owned.append(vid)
            ids.append(vid)
        def view(vid):
            code, body, _ = ctx.req("GET", f"/v1/volumes/{vid}")
            if code != 200:
                raise Fail(f"read owned volume -> {code}")
            return body
        before, sibling = (view(vid) for vid in ids)
        cap = before["limits"]["stored_bytes"]
        desired = cap * 2
        if desired > 10 * 1024 ** 4:
            raise Skip("owned fixture's budget cannot be doubled within the 10 TiB recovery bound")
        # Applied from the moment the PATCH is sent: a grant the server stored but whose answer was lost
        # (a timeout is code 0; an audit-row error after the save is a 400) must still be unset below,
        # or the next run skips on it ("already exists") and the feature stays unproven. Unset repeats safely.
        applied = True
        code, _, _ = admin_req("PATCH", admin, {"set": {"volStoredBudget": {"volumeId": ids[0], "bytes": desired}}})
        if code != 200:
            raise Fail(f"grant -> {code}, wanted 200")
        def wait_cap(expected):
            end = time.monotonic() + 60
            while True:
                current = view(ids[0])
                if current["limits"]["stored_bytes"] == expected:
                    return current
                if time.monotonic() >= end:
                    raise Fail("normal GET did not read the stored cap within 60 seconds")
                time.sleep(1)
        after = wait_cap(desired)
        for key in ("id", "type", "size_limit_bytes", "retention", "head_commit_id", "logical_bytes", "unique_bytes"):
            if after.get(key) != before.get(key):
                raise Fail(f"grant changed {key}, not just the stored allowance")
        if view(ids[1])["limits"] != sibling["limits"]:
            raise Fail("grant changed another volume's limits")
        code, current, _ = admin_req("GET", f"/internal/admin/orgs/{org}/volume-limits")
        if code != 200 or current["effective"] != state["effective"]:
            raise Fail("grant changed organization quotas")
        ctx.metric("cap_before_bytes", cap)
        ctx.metric("cap_granted_bytes", desired)
        code, _, _ = admin_req("PATCH", admin, {"unset": ["volStoredBudget"]})
        if code != 200:
            raise Fail(f"reset -> {code}")
        applied = False
        wait_cap(cap)
        ctx.metric("cap_restored_bytes", cap)
    finally:
        problems = []
        if applied:
            code, _, _ = admin_req("PATCH", admin, {"unset": ["volStoredBudget"]})
            if code != 200:
                problems.append(f"cleanup could not reset the owned grant: {code}")
        for vid in owned:
            code, _, _ = ctx.req("DELETE", f"/v1/volumes/{vid}")
            if code not in (204, 404):
                problems.append(f"cleanup of owned volume -> {code}")
        if problems:
            raise Fail("; ".join(problems))
