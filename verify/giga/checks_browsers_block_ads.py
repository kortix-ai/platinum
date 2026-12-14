"""block_ads: a browser created with it never sends a request to the built-in ad and tracker hosts.

POST /v1/browsers {block_ads: true} writes the hosts of apps/api/src/browsers/adHosts.ts into the guest's
/etc/hosts (service.ts writeAdHosts) before the create answers, on a cold create and on a warm pool claim
alike. browsers.block_ads creates one such browser (no proxy, so it runs on any target) and checks what a
caller sees: the answer says block_ads true, the guest's /etc/hosts holds the marked lines with a listed
host, and a page's fetch of that host fails while one of another host loads. A browser created without
it says block_ads false and its /etc/hosts holds none of the lines, and its page loads the same ad URL
(the control: the URL is reachable, so the block is what failed it).
"""
import os

from core import Fail, Skip, check
from checks_browsers import browsers_on, failure_metric
from checks_browsers_proxy_saver import ADS_MARK, AD_HOST, ORG_BROWSER_SWITCHES, _page_fetches

AD_URL = f"https://{AD_HOST}/pagead/js/adsbygoogle.js"
OTHER_URL = "https://www.cloudflare.com/cdn-cgi/trace"


def _create(ctx, block):
    body = {"name": f"giga-block-ads-{os.urandom(4).hex()}", **({"block_ads": True} if block else {})}
    code, b, _ = ctx.req("POST", "/v1/browsers", body, timeout=240, retry_503=False)
    if code == 503 and isinstance(b, dict) and b.get("code") == "browser_template_unavailable":
        raise Skip("the browser template is not ready on this target")
    if code == 400 and isinstance(b, dict) and "block_ads" in str(b.get("error", "")):
        raise Fail(f"the create refuses block_ads: {str(b)[:200]}")
    if code != 201 or not isinstance(b, dict) or b.get("status") != "running" or not b.get("sandbox_id"):
        raise Fail(f"create (block_ads={block}) -> {code}: {str(b)[:200]}")
    ctx.adopt(b["sandbox_id"])
    return b


def _seen(ctx, b):
    sid = b["sandbox_id"]
    marked = ctx.exec(sid, f"grep -c '{ADS_MARK}$' /etc/hosts", check_rc=False)[0].strip()
    lines = int(marked) if marked.isdigit() else 0
    has_host = lines > 0 and AD_HOST in ctx.exec(sid, f"grep '{ADS_MARK}$' /etc/hosts", check_rc=False)[0]
    fetched = _page_fetches(b["cdp_url"], [AD_URL, OTHER_URL])
    return lines, has_host, fetched


@check("browsers.block_ads", "browsers", kind="correctness", cost="heavy", serial=True)
def browsers_block_ads(ctx):
    # Never beside a check that changes the org's saver switches: they decide what a page's fetch gets.
    with ORG_BROWSER_SWITCHES, browsers_on(ctx), failure_metric(ctx):
        made = []
        try:
            on = _create(ctx, True)
            made.append(on)
            if on.get("block_ads") is not True:
                raise Fail(f"the create's answer says block_ads {on.get('block_ads')!r}, wanted true")
            lines, has_host, fetched = _seen(ctx, on)
            ctx.metric("ad_hosts_lines", lines)
            if not has_host:
                raise Fail(f"block_ads: /etc/hosts holds {lines} marked lines, without {AD_HOST}")
            if [fetched.get(AD_URL), fetched.get(OTHER_URL)] != ["blocked", "loaded"]:
                raise Fail(f"block_ads: a page's fetches {fetched}, wanted the ad host blocked and the other loaded")
            off = _create(ctx, False)
            made.append(off)
            if off.get("block_ads") not in (False, None):
                raise Fail(f"a create without block_ads answers block_ads {off.get('block_ads')!r}")
            lines, _, fetched = _seen(ctx, off)
            if lines:
                raise Fail(f"a browser created without block_ads has {lines} ad and tracker lines in /etc/hosts")
            if fetched.get(AD_URL) != "loaded":
                raise Skip(f"the ad URL does not load from this target even unblocked ({fetched.get(AD_URL)}): the block cannot be told apart")
        finally:
            for b in made:
                ctx.req("DELETE", f"/v1/browsers/{b['id']}", timeout=120)
