"""An operator's reversible exact-volume stored-byte grant. Never runs on Production."""
from __future__ import annotations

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
    Runs only on an exclusively owned local test org; never shares grants with an operator.
    Target metadata must identify that org. Optional metadata supplies owned local fixtures
    when no volume gateway runs; otherwise the check creates and cleans up its own pair."""
    with gutil.VOLUME_LOCK:
        _exact_grant(ctx)


def _exact_grant(ctx):
    mutating(ctx)
    if urlsplit(ctx.t.api).hostname not in ("localhost", "127.0.0.1", "::1"):
        raise Skip("grant eval requires an exclusively owned isolated local organization")
    isolated_org = ctx.t.meta.get("stored_budget_isolated_org")
    if not isolated_org:
        raise Skip("grant eval requires explicit isolated local organization ownership")
    code, me, _ = ctx.req("GET", "/v1/me")
    if code != 200 or not isinstance(me, dict):
        raise Fail(f"identity -> {code}")
    if me.get("role") != "admin":
        raise Skip("exact-volume recovery grant needs a platform admin; org credentials cannot enable it")
    org = me["orgId"]
    if org != isolated_org:
        raise Skip("authenticated org is not the exclusively owned local fixture org")
    admin = f"/internal/admin/org-overrides/{org}"
    code, state, _ = ctx.req("GET", f"/internal/admin/orgs/{org}/volume-limits")
    if code != 200:
        raise Fail(f"read existing override -> {code}")
    code, config, _ = ctx.req("GET", "/internal/admin/config.json")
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
        code, _, _ = ctx.req("PATCH", admin, {"set": {"volStoredBudget": {"volumeId": ids[0], "bytes": desired}}})
        if code != 200:
            raise Fail(f"grant -> {code}, wanted 200")
        applied = True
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
        code, current, _ = ctx.req("GET", f"/internal/admin/orgs/{org}/volume-limits")
        if code != 200 or current["effective"] != state["effective"]:
            raise Fail("grant changed organization quotas")
        ctx.metric("cap_before_bytes", cap)
        ctx.metric("cap_granted_bytes", desired)
        code, _, _ = ctx.req("PATCH", admin, {"unset": ["volStoredBudget"]})
        if code != 200:
            raise Fail(f"reset -> {code}")
        applied = False
        wait_cap(cap)
        ctx.metric("cap_restored_bytes", cap)
    finally:
        if applied:
            code, _, _ = ctx.req("PATCH", admin, {"unset": ["volStoredBudget"]})
            if code != 200:
                raise Fail(f"cleanup could not reset the owned grant: {code}")
        for vid in owned:
            code, _, _ = ctx.req("DELETE", f"/v1/volumes/{vid}")
            if code not in (204, 404):
                raise Fail(f"cleanup of owned volume -> {code}")
