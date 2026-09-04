import json
from pathlib import Path

import platinum

FIX = Path(__file__).resolve().parents[2] / "sdk-ts" / "test" / "fixtures"


def test_manifest_matches_what_celld_wrote() -> None:
    # The fixture is a manifest celld 0.3.0 itself produced for this wrangler.json.
    wrangler = json.loads((FIX / "wrangler.pi-agent.json").read_text())
    celld = json.loads((FIX / "celld-manifest.json").read_text())
    m = platinum.manifest_from_wrangler(wrangler)
    assert m["script_name"] == celld["script_name"]
    assert m["main_module"] == celld["main_module"]
    assert m["do_classes"] == celld["do_classes"]
    assert m["sqlite_classes"] == celld["sqlite_classes"]
    assert m["raw_metadata"] == celld["raw_metadata"]


def test_built_project_matches_celld_including_the_service_binding() -> None:
    """The translated config the Platinum build emits vs the manifest celld wrote for
    it. Without the `services` entry a deployed queue consumer never runs."""
    built = json.loads((FIX / "wrangler.shop.translated.json").read_text())
    shop = json.loads((FIX / "celld-manifest.shop.json").read_text())
    m = platinum.manifest_from_wrangler(built)
    assert m["do_classes"] == shop["do_classes"]
    assert m["sqlite_classes"] == shop["sqlite_classes"]
    strip = lambda bs: [b for b in bs if not (b["type"] == "plain_text" and b["name"] == "__PLATINUM_BINDINGS")]
    assert strip(m["raw_metadata"]["bindings"]) == strip(shop["raw_metadata"]["bindings"])
    assert {"name": "__PT_SELF", "service": "shop", "type": "service"} in m["raw_metadata"]["bindings"]


def test_vars_sorted_after_durable_objects_and_no_name_refused() -> None:
    m = platinum.manifest_from_wrangler({"name": "w", "vars": {"Z": "1", "A": "2"}, "durable_objects": {"bindings": [{"name": "D", "class_name": "C"}]}})
    assert [b["name"] for b in m["raw_metadata"]["bindings"]] == ["D", "A", "Z"]
    try:
        platinum.manifest_from_wrangler({"name": ""})
    except ValueError as e:
        assert "name" in str(e)
    else:
        raise AssertionError("expected ValueError")


def test_parse_jsonc() -> None:
    assert platinum.parse_jsonc('{\n // c\n "a": [1,2,], /* b */ "u": "http://x/*y*/",\n}') == {"a": [1, 2], "u": "http://x/*y*/"}
