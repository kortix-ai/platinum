"""Compare the MCP volume list text to the API types, never to the legacy sync mode."""
from checks_mcp_browsers import _Mcp, _ok, _text
from core import Fail, Skip, check


@check("mcp.volume_labels", "volume", kind="correctness", cost="light")
def volume_labels(ctx):
    """volume_list identifies Drives and Disks while retaining the structured sync mode."""
    code, body, _ = ctx.req("GET", "/v1/volumes?limit=50")
    if code != 200:
        raise Fail(f"GET /v1/volumes returned {code}")
    labels = {"sharedfs": "Drive", "block": "Disk"}
    expected = {v["id"]: labels[v["type"]] for v in body["volumes"]}
    res = _Mcp(ctx).call("volume_list", {"limit": 50})
    _ok("volume_list", res)
    lines = _text(res).splitlines()
    matched = 0
    for row in res["structuredContent"]["volumes"]:
        vid = row["id"]
        if vid not in expected:
            continue
        if not any(line.split()[1:3] == [vid, expected[vid]] for line in lines):
            raise Fail(f"volume_list expected {expected[vid]} after the volume id")
        if "sync_mode" not in row:
            raise Fail("volume_list lost structured sync_mode")
        matched += 1
    ctx.metric("mcp_volume_labels", matched)
    if not matched:
        raise Skip("no volumes common to the REST and MCP pages")
