"""Compare the MCP volume list text to the API types, never to the legacy sync mode."""
from checks_deep_volumes import _VOL, Vols
from checks_mcp_browsers import _Mcp, _ok, _text
from core import Fail, Skip, check


@check("mcp.volume_labels", "volume", kind="correctness", cost="light")
def volume_labels(ctx):
    """volume_list identifies Drives and Disks while retaining the structured sync mode."""
    labels = {"sharedfs": "Drive", "block": "Disk"}
    with _VOL:
        vols = Vols(ctx)
        try:
            made = {}
            for kind, label in labels.items():
                _, v = vols.make(f"mcp-{kind}", type=kind)
                if v.get("type") != kind:
                    raise Skip(f"{kind} volumes are not served on {ctx.t.name}")
                made[v["id"]] = label
            res = _Mcp(ctx).call("volume_list", {"limit": 50})
            _ok("volume_list", res)
        finally:
            vols.cleanup()
    lines = [line.split() for line in _text(res).splitlines()]
    rows = {row["id"]: row for row in res["structuredContent"]["volumes"]}
    for vid, label in made.items():
        if vid not in rows:
            raise Fail(f"volume_list lacks the {label} just made")
        if not any(f[1:3] == [vid, label] for f in lines):
            raise Fail(f"volume_list expected {label} after the volume id")
        if "sync_mode" not in rows[vid]:
            raise Fail("volume_list lost structured sync_mode")
    ctx.metric("mcp_volume_labels", len(made))
