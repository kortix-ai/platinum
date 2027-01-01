"""Identity changes invalidate descriptive comparison; unknown is never stable."""
import copy
import unittest

import loadlab_identity as identity


def product_fixture(build="git:aaaaaaaaaaaa", at=50):
    return {"schema_version": 1, "observed_at": at, "completed_at": at + 1,
            "control_plane_version": build, "errors": [], "hosts": {
                "host-a": {"boot_id": "11111111-2222-3333-4444-555555555555",
                           "kernel_release": "6.8.0-fixture", "agent_invocation_id": "a" * 32,
                           "agent_main_pid": 123, "agent_executable_stat": "1:2:4096:mtime:ctime",
                           "agent_executable_sha256": "b" * 64}}}


class RuntimeIdentityTests(unittest.TestCase):
    def test_a_served_version_names_one_exact_commit(self):
        sha = "0123456789abcdef0123456789abcdef01234567"
        for version in ("git:" + sha, "git:" + sha[:12]):
            self.assertTrue(identity.names_source(version, sha), version)
        for version in ("git:" + sha[:11], "git:" + sha[:13], "git:" + "f" * 12, "git:" + "f" * 40,
                        sha, "git:" + sha.upper(), "", None):
            self.assertFalse(identity.names_source(version, sha), version)
        self.assertFalse(identity.names_source("git:" + sha[:12], sha[:12]))

    def test_collection_times_and_host_enumeration_order_are_not_product_changes(self):
        before = product_fixture()
        before["hosts"]["host-b"] = copy.deepcopy(before["hosts"]["host-a"])
        after = copy.deepcopy(before)
        after["hosts"] = dict(reversed(list(after["hosts"].items())))
        after.update(observed_at=700, completed_at=701)
        self.assertEqual(identity.signature(before), identity.signature(after))
        self.assertIs(identity.stability(before, after)["stable"], True)

    def test_runtime_generation_binary_kernel_and_host_changes_are_not_same_product(self):
        changes = {"boot_id": "aaaaaaaa-2222-3333-4444-555555555555",
                   "kernel_release": "6.9.0-fixture", "agent_invocation_id": "c" * 32,
                   "agent_main_pid": 456, "agent_executable_stat": "1:3:4096:new:ctime",
                   "agent_executable_sha256": "d" * 64}
        before = product_fixture()
        for field, value in changes.items():
            with self.subTest(field=field):
                after = copy.deepcopy(before)
                after["hosts"]["host-a"][field] = value
                self.assertNotEqual(identity.signature(before), identity.signature(after))
                observed = identity.stability(before, after)
                self.assertIs(observed["stable"], False)
                self.assertIn("host-a:" + field, observed["changes"])
                self.assertIsNone(observed["signature"])
        after = product_fixture("git:cccccccccccc")
        self.assertIn("control_plane_version", identity.stability(before, after)["changes"])
        after = copy.deepcopy(before)
        after["hosts"]["host-b"] = after["hosts"].pop("host-a")
        self.assertIn("host_set", identity.stability(before, after)["changes"])

    def test_missing_and_failed_observation_is_unproven_not_equal_empty_identity(self):
        for field in ("boot_id", "kernel_release", "agent_invocation_id", "agent_main_pid",
                      "agent_executable_stat", "agent_executable_sha256"):
            with self.subTest(field=field):
                missing = product_fixture()
                missing["hosts"]["host-a"].pop(field)
                self.assertIsNone(identity.signature(missing))
                self.assertIsNone(identity.stability(missing, missing)["stable"])
        for mutate in (lambda p: p.update(hosts={}), lambda p: p.update(errors=["probe failed"]),
                       lambda p: p["hosts"]["host-a"].update(error="unreadable"),
                       lambda p: p.update(control_plane_version="dev"),
                       lambda p: p["hosts"]["host-a"].update(agent_main_pid=True)):
            missing = product_fixture()
            mutate(missing)
            self.assertIsNone(identity.signature(missing))
            self.assertIsNone(identity.stability(missing, missing)["stable"])

    def test_known_change_survives_partial_collection(self):
        before, after = product_fixture(), product_fixture()
        after["hosts"]["host-a"]["kernel_release"] = "different"
        after["hosts"]["host-a"].pop("agent_executable_sha256")
        observed = identity.stability(before, after)
        self.assertIs(observed["stable"], False)
        self.assertIn("host-a:kernel_release", observed["changes"])

    def test_snapshots_must_bind_the_recorded_product_and_enclose_measurement(self):
        before, after = product_fixture(at=50), product_fixture(at=650)
        source = {"product_identity": before["control_plane_version"],
                  "product_observation": identity.stability(before, after)}
        self.assertEqual(identity.bound_signature(source, 100, 620), (identity.signature(before), None))
        for begin, end in ((None, 620), (100, None), (100, float("nan")), (True, 620), (100, 100)):
            self.assertIsNone(identity.bound_signature(source, begin, end)[0])
        for mutate, reason in (
            (lambda s: s.update(product_identity="git:cccccccccccc"), "runtime_identity_unbound"),
            (lambda s: s["product_observation"]["before"].update(completed_at=101), "identity_interval_unproven"),
            (lambda s: s["product_observation"]["after"].update(observed_at=619), "identity_interval_unproven"),
            (lambda s: s["product_observation"]["before"].pop("completed_at"), "identity_interval_unproven"),
        ):
            changed = copy.deepcopy(source)
            mutate(changed)
            self.assertEqual(identity.bound_signature(changed, 100, 620)[1], reason)

    def test_claimed_stable_flags_cannot_override_changed_or_missing_raw_snapshots(self):
        before, after = product_fixture(), product_fixture(at=650)
        after["hosts"]["host-a"]["agent_executable_sha256"] = "f" * 64
        source = {"product_identity": before["control_plane_version"], "product_observation": {
            "stable": True, "signature": identity.signature(before), "before": before, "after": after}}
        self.assertEqual(identity.bound_signature(source, 100, 620)[1], "runtime_identity_changed")
        source["product_observation"].pop("before")
        self.assertEqual(identity.bound_signature(source, 100, 620)[1], "runtime_identity_unproven")


if __name__ == "__main__":
    unittest.main()
