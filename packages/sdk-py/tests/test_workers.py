import json
from pathlib import Path

import platinum

FIX = Path(__file__).resolve().parents[2] / "sdk-ts" / "test" / "fixtures"


def test_manifest_matches_what_celld_wrote() -> None:
    # The fixture is a manifest celld 0.6.2 itself produced for this wrangler.json.
    wrangler = json.loads((FIX / "wrangler.pi-agent.json").read_text())
    celld = json.loads((FIX / "celld-manifest.json").read_text())
    m = platinum.manifest_from_wrangler(wrangler)
    assert m["script_name"] == celld["script_name"]
    assert m["main_module"] == celld["main_module"]
    assert m["do_classes"] == celld["do_classes"]
    assert m["sqlite_classes"] == celld["sqlite_classes"]
    assert m["raw_metadata"] == celld["raw_metadata"]


def test_services_and_vars_match_celld_order_and_shapes() -> None:
    cfg = json.loads((FIX / "wrangler.services.json").read_text())
    want = json.loads((FIX / "celld-manifest.services.json").read_text())
    m = platinum.manifest_from_wrangler(cfg)
    assert m["do_classes"] == want["do_classes"]
    assert m["sqlite_classes"] == want["sqlite_classes"]
    assert m["raw_metadata"] == want["raw_metadata"]


def test_what_only_celld_can_deploy_is_refused_by_name() -> None:
    for cfg, needle in [({"name": "w", "kv_namespaces": [{"binding": "KV", "id": "x"}], "queues": {}}, "kv_namespaces, queues"),
                        ({"name": "w", "vars": {"LIMITS": {"items": 10}}}, "LIMITS must be a string")]:
        try:
            platinum.manifest_from_wrangler(cfg)
            raise AssertionError("not refused")
        except ValueError as e:
            assert needle in str(e)
    assert platinum.manifest_from_wrangler({"name": "w", "kv_namespaces": []})["script_name"] == "w"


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
