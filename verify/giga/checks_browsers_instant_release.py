"""Instant release (flags.browser_instant_release, org override `browserInstantRelease`; browsers/service.ts
deleteBrowser): DELETE /v1/browsers/:id of an org that has it marks the browser deleted and answers
{status: "deleting"} at once; its sandbox is deleted right after, in the background, through the sandbox
route as before. A read shows `deleting` until the sandbox is gone, then `deleted`.

browsers.instant_release sets the org's `browserInstantRelease` override with the target's operator
credential (none: Skip), and with it off and then on creates browsers one at a time (on the managed
proxy when the target takes it, else direct, said so) and times each DELETE:

- off: every DELETE answers `deleted`, its sandbox already gone;
- on: every DELETE answers `deleting`; a read then shows `deleting` or `deleted`, and `deleted` within
  DELETED_WITHIN_S, its sandbox gone (404, or deleted/stopping);
- delete then create: BURST browsers deleted at once and BURST more created right after all answer
  201 running.

Metrics: instant_release (each phase's DELETE times, p50 and max, and the reads' deleting-to-deleted
times). The override is put back as it was.
"""
import os
import time

from core import Fail, Skip, check
from checks_browsers import browsers_on, failure_metric

SETTLE_S = 60  # app_config refreshes every 20 s on every control-plane node (config.ts REFRESH_MS)
N = 3
BURST = 3
DELETED_WITHIN_S = 30
REFUSED = ((400, "residential_proxy_unavailable"), (402, "residential_proxy_requires_payment"))
GONE_STATES = ("deleted", "stopping")


def p50(xs):
    s = sorted(xs)
    return s[len(s) // 2] if s else None


def verdict(on, answers):
    """What is wrong with one phase's DELETE answers (dicts with the answer's status), or None."""
    if not answers:
        return "no DELETE answered"
    want = "deleting" if on else "deleted"
    bad = [a.get("status") for a in answers if a.get("status") != want]
    if bad:
        return f"instant release {'on' if on else 'off'}: DELETE answered {bad}, not {want!r}"
    return None


def _operator_key(ctx):
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _patch(ctx, admin, org, body):
    code, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{org}", body, retry_503=False,
                         headers={"Authorization": f"Bearer {admin}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {code}: {str(b)[:200]}")
    return b


class _Maker:
    """Creates the check's browsers: on the managed proxy while the target takes it, else direct."""

    def __init__(self, ctx):
        self.ctx, self.managed = ctx, True

    def create(self, name):
        body = {"name": name}
        if self.managed:
            body["proxy"] = {"type": "managed", "country": "US"}
        code, b, _ = self.ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False)
        if self.managed and (code, (b or {}).get("code")) in REFUSED:
            self.managed = False
            self.ctx.note("managed proxies are refused on this target: the browsers run direct")
            return self.create(name)
        if code != 201 or not isinstance(b, dict) or b.get("status") != "running":
            raise Fail(f"browser create -> {code}: {str(b)[:200]}")
        return b


def _sandbox_gone(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", retry_503=False)
    return code == 404 or (code == 200 and isinstance(b, dict) and (b.get("state") in GONE_STATES or b.get("deletedAt") or b.get("deleted_at")))


def _delete(ctx, b):
    t0 = time.monotonic()
    code, body, _ = ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120, retry_503=False)
    ms = round((time.monotonic() - t0) * 1000)
    if code != 200 or not isinstance(body, dict):
        raise Fail(f"DELETE /v1/browsers/{b['id']} -> {code}: {str(body)[:200]}")
    return {"id": b["id"], "sandbox_id": b.get("sandbox_id"), "status": body.get("status"), "ms": ms}


def _until_deleted(ctx, a):
    """Reads the browser until it says deleted; the first read's status and the time to `deleted`."""
    t0, first = time.monotonic(), None
    while True:
        code, g, _ = ctx.req("GET", f"/v1/browsers/{a['id']}", retry_503=False)
        st = (g or {}).get("status") if code == 200 and isinstance(g, dict) else None
        if first is None:
            first = st
        if st not in ("deleting", "deleted"):
            raise Fail(f"{a['id']}: read {code} {st!r} after an instant release, not deleting or deleted")
        if st == "deleted":
            return first, round((time.monotonic() - t0) * 1000)
        if time.monotonic() - t0 > DELETED_WITHIN_S:
            raise Fail(f"{a['id']}: still deleting {DELETED_WITHIN_S} s after its DELETE")
        time.sleep(0.2)


def _phase(ctx, maker, on):
    answers = []
    for i in range(N):
        answers.append(_delete(ctx, maker.create(f"giga-instant-release-{'on' if on else 'off'}-{i}")))
        a = answers[-1]
        if on and a["status"] == "deleting":
            a["first_read"], a["to_deleted_ms"] = _until_deleted(ctx, a)
        if a["sandbox_id"] and not _sandbox_gone(ctx, a["sandbox_id"]):
            raise Fail(f"{a['id']}: its sandbox {a['sandbox_id']} is not gone once the browser reads deleted")
    bad = verdict(on, answers)
    if bad:
        raise Fail(bad)
    return answers


@check("browsers.instant_release", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_instant_release(ctx):
    """With instant release a DELETE answers `deleting` before the sandbox goes and the browser reads `deleted`
    once it is gone; without it the DELETE waits, as before; a delete-then-create burst all starts."""
    with browsers_on(ctx), failure_metric(ctx):
        admin = _operator_key(ctx)
        if not admin:
            raise Skip("no operator credential: the org's browserInstantRelease override cannot be set")
        code, me, _ = ctx.req("GET", "/v1/auth/me", retry_503=False)
        org = (me or {}).get("orgId") if code == 200 and isinstance(me, dict) else None
        if not org:
            raise Fail(f"GET /v1/auth/me -> {code}: {str(me)[:160]}")
        maker, old, out = _Maker(ctx), None, {}
        try:
            old = _patch(ctx, admin, org, {"set": {"browserInstantRelease": False}}).get("old") or {}
            time.sleep(SETTLE_S)
            off = _phase(ctx, maker, False)
            _patch(ctx, admin, org, {"set": {"browserInstantRelease": True}})
            time.sleep(SETTLE_S)
            on = _phase(ctx, maker, True)
            # Delete then create: the deleted browsers' sandboxes still going while the next ones start.
            first = [maker.create(f"giga-instant-release-burst-{i}") for i in range(BURST)]
            gone = [_delete(ctx, b) for b in first]
            then = [maker.create(f"giga-instant-release-after-{i}") for i in range(BURST)]
            for b in then:
                _delete(ctx, b)
            out = {
                "managed_proxy": maker.managed,
                "off_delete_ms": [a["ms"] for a in off], "off_delete_p50_ms": p50([a["ms"] for a in off]),
                "on_delete_ms": [a["ms"] for a in on], "on_delete_p50_ms": p50([a["ms"] for a in on]),
                "on_first_read": [a.get("first_read") for a in on],
                "deleting_to_deleted_ms": [a.get("to_deleted_ms") for a in on],
                "burst_deleted": [a["status"] for a in gone], "burst_created_after": len(then),
            }
            ctx.metric("instant_release", out)
        finally:
            if isinstance(old, dict):
                if isinstance(old.get("browserInstantRelease"), bool):
                    _patch(ctx, admin, org, {"set": {"browserInstantRelease": old["browserInstantRelease"]}})
                else:
                    _patch(ctx, admin, org, {"unset": ["browserInstantRelease"]})
