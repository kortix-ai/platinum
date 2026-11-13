"""Tests for env_parity.py: `python3 -m unittest discover -s verify/env-parity -p 'test_*.py'`."""
import json
import shutil
import tempfile
import unittest
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(__file__))
import env_parity as ep  # noqa: E402


def snap(*lines):
    return ep.parse("\n".join(lines))


ALLOW = {
    "knobs": ["PT_CH_PRIVDROP", "PT_REGION"],
    "per_machine": {"agent": {"HOST_ID": "own id"}},
    "prod_only": {"cp": {"STRIPE_SECRET_KEY": "payments"}},
    "lane_only": {"cp": {"PT_SPAWN_BURST": "load tests"}},
    "value_differs": {},
}


def test_hint_secret_missing_on_prod_is_drift_both_ways():
    # 2026-11-11: the lane had EDGE_HINT_SECRET, prod's EU CP did not.
    prod = {"eu": snap("cp:EDGE_HINT_SECRET#aaaaaaaaaaaa", "cp:X#000000000000"), "us": snap("cp:X#000000000000")}
    lane = {"lane": snap("cp:EDGE_HINT_SECRET#bbbbbbbbbbbb", "cp:X#111111111111")}
    drift, _ = ep.compare({"eu": prod["us"]}, lane, ALLOW)
    assert ("lane", "cp", "set on the lane, not on prod", "EDGE_HINT_SECRET", None) in drift
    drift, _ = ep.compare(prod, lane, ALLOW)
    assert any(d[0] == "prod" and d[3] == "EDGE_HINT_SECRET" for d in drift)


def test_a_host_missing_a_hardening_switch_is_named():
    prod = {f"h{i}": snap(f"agent:HOST_ID#{i:012d}", "agent:PT_CH_PRIVDROP#cccccccccccc", "agent:PT_CH_PRIVDROP=1") for i in range(3)}
    prod["fast"] = snap("agent:HOST_ID#999999999999")
    drift, _ = ep.compare(prod, {"lane": snap("agent:HOST_ID#777777777777", "agent:PT_CH_PRIVDROP#dddddddddddd", "agent:PT_CH_PRIVDROP=1")}, ALLOW)
    assert drift == [("prod", "agent", "missing on fast", "PT_CH_PRIVDROP", None)]
    assert ep.grouped(drift) == ["prod agent: missing on fast: PT_CH_PRIVDROP"]


def test_per_machine_values_and_allowed_one_sided_names_are_quiet():
    prod = {"a": snap("agent:HOST_ID#000000000001", "cp:STRIPE_SECRET_KEY#eeeeeeeeeeee"),
            "b": snap("agent:HOST_ID#000000000002", "cp:STRIPE_SECRET_KEY#eeeeeeeeeeee")}
    lane = {"lane": snap("agent:HOST_ID#000000000003", "cp:PT_SPAWN_BURST#ffffffffffff")}
    drift, stale = ep.compare(prod, lane, ALLOW)
    assert drift == [] and stale == []


def test_secret_values_are_compared_by_hash_only():
    # A differing secret between prod machines is drift, and its value is never printed.
    prod = {"a": snap("agent:PT_S3_SECRET_KEY#111111111111"), "b": snap("agent:PT_S3_SECRET_KEY#222222222222")}
    drift, _ = ep.compare(prod, {"lane": snap("agent:PT_S3_SECRET_KEY#333333333333")}, ALLOW)
    assert drift == [("prod", "agent", "value differs between machines (a | b)", "PT_S3_SECRET_KEY", None)]


def test_knob_value_must_be_one_prod_runs():
    prod = {"eu": snap("cp:PT_REGION#aaaaaaaaaaaa", "cp:PT_REGION=eu-west"), "us": snap("cp:PT_REGION#bbbbbbbbbbbb", "cp:PT_REGION=us-east")}
    allow = dict(ALLOW, per_machine={"cp": {"PT_REGION": "regional"}})
    assert ep.compare(prod, {"lane": snap("cp:PT_REGION#cccccccccccc", "cp:PT_REGION=eu-west")}, allow)[0] == []
    drift, _ = ep.compare(prod, {"lane": snap("cp:PT_REGION#dddddddddddd", "cp:PT_REGION=ap-south")}, allow)
    assert drift == [("lane", "cp", "knob value differs", "PT_REGION", "prod eu-west/us-east, lane ap-south")]


def test_stale_allow_entries_are_reported():
    prod = {"a": snap("cp:X#000000000000")}
    _, stale = ep.compare(prod, {"lane": snap("cp:X#000000000000")}, ALLOW)
    assert "prod_only cp: STRIPE_SECRET_KEY" in stale


def _collect_never_prints_a_secret_value(tmp_path):
    # collect.sh hashes every value and prints a value only for a non-secret knob.
    import pathlib
    tmp_path = pathlib.Path(tmp_path)
    env = tmp_path / "unit.env"
    env.write_text("PT_CH_PRIVDROP=1\nSTRIPE_SECRET_KEY=sk_live_never\n")
    fake = tmp_path / "systemctl"
    fake.write_text(f"#!/bin/bash\n[ \"$1\" = cat ] && [ \"$2\" = platinum-host-agent ] && echo 'EnvironmentFile={env}' && exit 0\nexit 1\n")
    fake.chmod(0o755)
    if not shutil.which("sha256sum"):
        shim = tmp_path / "sha256sum"; shim.write_text("#!/bin/bash\nexec shasum -a 256 \"$@\"\n"); shim.chmod(0o755)
    script = "SALT=00 KNOBS='PT_CH_PRIVDROP STRIPE_SECRET_KEY'\n" + open(os.path.join(os.path.dirname(__file__), "collect.sh")).read()
    out = subprocess.run(["bash", "-s"], input=script, capture_output=True, text=True,
                         env=dict(os.environ, PATH=f"{tmp_path}:{os.environ['PATH']}")).stdout
    assert "agent:PT_CH_PRIVDROP=1" in out
    assert "sk_live_never" not in out and "agent:STRIPE_SECRET_KEY#" in out


def _cli_exit_codes(tmp_path):
    import pathlib
    tmp_path = pathlib.Path(tmp_path)
    a = tmp_path / "allow.json"; a.write_text(json.dumps(ALLOW))
    p = tmp_path / "p.snap"; p.write_text("cp:X#000000000000\n")
    l = tmp_path / "l.snap"; l.write_text("cp:X#000000000000\ncp:Y#000000000000\n")
    run = lambda *x: subprocess.run([sys.executable, os.path.join(os.path.dirname(__file__), "env_parity.py"), "--allow", str(a), *x],
                                    capture_output=True, text=True)
    assert run("--prod", f"p={p}", "--lane", f"l={p}").returncode == 0
    r = run("--prod", f"p={p}", "--lane", f"l={l}")
    assert r.returncode == 1 and "lane cp: set on the lane, not on prod: Y" in r.stdout


class EnvParityTest(unittest.TestCase):
    def test_hint_secret_missing_on_prod_is_drift_both_ways(self): test_hint_secret_missing_on_prod_is_drift_both_ways()
    def test_a_host_missing_a_hardening_switch_is_named(self): test_a_host_missing_a_hardening_switch_is_named()
    def test_per_machine_values_and_allowed_one_sided_names_are_quiet(self): test_per_machine_values_and_allowed_one_sided_names_are_quiet()
    def test_secret_values_are_compared_by_hash_only(self): test_secret_values_are_compared_by_hash_only()
    def test_knob_value_must_be_one_prod_runs(self): test_knob_value_must_be_one_prod_runs()
    def test_stale_allow_entries_are_reported(self): test_stale_allow_entries_are_reported()

    def test_collect_never_prints_a_secret_value(self):
        with tempfile.TemporaryDirectory() as d:
            _collect_never_prints_a_secret_value(d)

    def test_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as d:
            _cli_exit_codes(d)

    def test_checked_in_allow_file_is_valid(self):
        with open(os.path.join(os.path.dirname(__file__), "allow.json")) as f:
            a = json.load(f)
        for kind in ("per_machine", "prod_only", "lane_only", "value_differs"):
            for role, entries in a.get(kind, {}).items():
                self.assertIn(role, ("cp", "edge", "agent"), f"{kind}: unknown role {role}")
                for name, why in entries.items():
                    self.assertTrue(why.strip(), f"{kind} {role}: {name} needs a reason")
        for k in a.get("knobs", []):
            self.assertNotRegex(k, r"KEY|SECRET|TOKEN|PASSWORD|DSN|_URL", f"knob {k} looks secret: values of knobs are printed")


if __name__ == "__main__":
    unittest.main()
