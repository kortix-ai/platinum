#!/usr/bin/env python3
"""Pure regression checks for the explicit JuiceFS outage test driver."""
import importlib.util
import pathlib
import tempfile
import unittest
from unittest import mock

PATH = pathlib.Path(__file__).with_name("juicefs-outage-driver.py")
SPEC = importlib.util.spec_from_file_location("juicefs_outage_driver", PATH)
mod = importlib.util.module_from_spec(SPEC)
assert SPEC.loader
SPEC.loader.exec_module(mod)


class OutageDriverTest(unittest.TestCase):
    def test_only_known_dependency_documents_cgroup_scoped_both_directions(self):
        token = "a" * 24
        doc, ownership = mod.nft_document(token, "/system.slice/platinum-juicefs-mount.service", ["192.0.2.4", "2001:db8::4"], 443)
        self.assertIn("create table inet platinum_jfs_outage_" + token, doc)
        self.assertIn("add chain inet platinum_jfs_outage_" + token + " input", doc)
        self.assertIn("add chain inet platinum_jfs_outage_" + token + " output", doc)
        self.assertEqual(doc.count("socket cgroupv2 level 2"), 4)
        self.assertEqual(len(ownership), 4)
        self.assertIn('ip daddr 192.0.2.4 tcp dport 443 counter drop comment "pt-jfs-' + token + '-out-0"', doc)
        self.assertIn('ip6 saddr 2001:db8::4 tcp sport 443 counter drop comment "pt-jfs-' + token + '-in-1"', doc)
        self.assertNotIn("flush", doc)
        self.assertEqual({entry["chain"] for entry in ownership}, {"input", "output"})

    def test_object_endpoint_never_needs_or_accepts_caller_ip(self):
        infos = [(None, None, None, None, ("2001:db8::8", 443, 0, 0)), (None, None, None, None, ("192.0.2.8", 443))]
        with mock.patch.object(mod.socket, "getaddrinfo", return_value=infos):
            self.assertEqual(mod.endpoint("https://object.example", "object"), (["192.0.2.8", "2001:db8::8"], 443))
        with self.assertRaises(mod.Refuse):
            mod.endpoint("https://user:password@object.example", "object")

    def test_metadata_requires_canonical_juicefs_database_path(self):
        with mock.patch.object(mod.socket, "getaddrinfo", return_value=[(None, None, None, None, ("192.0.2.9", 5432))]):
            self.assertEqual(mod.endpoint("postgres://juicefs_dev@meta.example:5432/juicefs_dev?sslmode=verify-full", "metadata"), (["192.0.2.9"], 5432))
        with self.assertRaises(mod.Refuse):
            mod.endpoint("postgres://juicefs_dev@meta.example/not-juicefs", "metadata")

    def test_dependency_guard_parses_both_trusted_carrier_dependencies(self):
        env = {"PT_JUICEFS_META_URL": "postgres://juicefs_dev@meta.example/juicefs_dev",
               "PT_JUICEFS_S3_ENDPOINT": "https://object.example"}
        with mock.patch.object(mod.socket, "getaddrinfo", return_value=[(None, None, None, None, ("192.0.2.9", 443))]):
            deps = mod.trusted_dependencies(env)
        self.assertEqual(set(deps), {"metadata", "object"})
        env["PT_JUICEFS_S3_ENDPOINT"] = "https://user:secret@object.example"
        with self.assertRaises(mod.Refuse):
            mod.trusted_dependencies(env)

    def test_established_client_may_use_the_other_trusted_dependency_but_not_an_unrelated_peer(self):
        unit = {"Clients": "11:123"}
        deps = {"metadata": (["192.0.2.9"], 5432), "object": (["2001:db8::9"], 443)}
        # Actual `ss -Htnp state established` rows omit the State column.
        permitted = ('0 72 10.0.0.1:1 192.0.2.9:5432 users:(("juicefs",pid=11,fd=3))\n'
                     '0 0 [2001:db8::1]:1 [2001:db8::9]:443 users:(("juicefs",pid=11,fd=4))\n')
        with mock.patch.object(mod, "verified_system_binary", return_value="ss"), mock.patch.object(mod, "run", return_value=permitted):
            mod.refuse_uncovered_established_clients(unit, deps)
        unrelated = permitted.replace("2001:db8::9", "2001:db8::10")
        with mock.patch.object(mod, "verified_system_binary", return_value="ss"), mock.patch.object(mod, "run", return_value=unrelated):
            with self.assertRaises(mod.Refuse):
                mod.refuse_uncovered_established_clients(unit, deps)

    def test_token_cannot_escape_fixed_root_state_directory(self):
        self.assertEqual(mod.state_path("b" * 24).name, "b" * 24 + ".json")
        for bad in ("../x", "x" * 24, "B" * 24, "a" * 23):
            with self.assertRaises(mod.Refuse):
                mod.state_path(bad)

    def test_foreign_rule_or_chain_never_passes_ownership_proof(self):
        state = {"table": "platinum_jfs_outage_" + "c" * 24,
                 "unit": {"ControlGroup": "/system.slice/platinum-juicefs-mount.service"},
                 "ownership": [
                     {"comment": "one", "chain": "output", "family": "ip", "address": "192.0.2.1", "port": 443, "direction": "daddr"},
                     {"comment": "two", "chain": "input", "family": "ip", "address": "192.0.2.1", "port": 443, "direction": "saddr"},
                 ]}
        good = {"nftables": [
            {"metainfo": {"version": "1.0"}}, {"table": {"family": "inet", "name": state["table"], "handle": 1}},
            {"chain": {"family": "inet", "table": state["table"], "name": "input", "hook": "input", "type": "filter", "prio": -300, "policy": "accept", "handle": 2}},
            {"chain": {"family": "inet", "table": state["table"], "name": "output", "hook": "output", "type": "filter", "prio": -300, "policy": "accept", "handle": 3}},
            {"rule": {"family": "inet", "table": state["table"], "chain": "output", "comment": "one", "handle": 4, "expr": mod.typed_rule_expr(state["ownership"][0], state["unit"]["ControlGroup"])[:3] + [{"counter":{"packets":0,"bytes":0}}, {"drop":None}]}},
            {"rule": {"family": "inet", "table": state["table"], "chain": "input", "comment": "two", "handle": 5, "expr": mod.typed_rule_expr(state["ownership"][1], state["unit"]["ControlGroup"])[:3] + [{"counter":{"packets":9,"bytes":99}}, {"drop":None}]}},
        ]}
        self.assertEqual(mod.verify_owned_listing(state, __import__("json").dumps(good)), good)
        text = (f'table inet {state["table"]} {{\n chain input {{\n  type filter hook input priority -300; policy accept;\n'
                '  socket cgroupv2 level 2 "system.slice/platinum-juicefs-mount.service" ip saddr 192.0.2.1 tcp sport 443 counter packets 9 bytes 99 drop comment "two"\n }\n'
                ' chain output {\n  type filter hook output priority -300; policy accept;\n'
                '  socket cgroupv2 level 2 "system.slice/platinum-juicefs-mount.service" ip daddr 192.0.2.1 tcp dport 443 counter packets 0 bytes 0 drop comment "one"\n }\n}\n')
        mod.verify_owned_text_listing(state, text)
        for bad in (text.replace('level 2', 'level 3'), text.replace('comment "one"', 'comment "bad"'), text.replace('drop comment "one"', 'accept comment "one"')):
            with self.assertRaises(mod.Refuse): mod.verify_owned_text_listing(state, bad)
        missing = __import__("json").loads(__import__("json").dumps(good))
        self.assertEqual(mod.verify_owned_listing(state, __import__("json").dumps(missing)), missing)
        present = __import__("json").loads(__import__("json").dumps(good))
        present["nftables"][4]["rule"]["expr"][0]["match"]["left"]["socket"]["level"] = 2
        self.assertEqual(mod.verify_owned_listing(state, __import__("json").dumps(present)), present)
        wrong = __import__("json").loads(__import__("json").dumps(good))
        wrong["nftables"][4]["rule"]["expr"][0]["match"]["left"]["socket"] = {"key":"cgroupv2","level":3}
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(wrong))
        numeric = __import__("json").loads(__import__("json").dumps(good))
        numeric["nftables"][4]["rule"]["expr"][0]["match"]["right"] = "3070"
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(numeric))
        self.assertEqual(mod.verify_owned_listing(state, __import__("json").dumps(numeric), "3070"), numeric)
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(numeric), "3071")
        for invalid_right in (None, 3070, [], {}):
            invalid = __import__("json").loads(__import__("json").dumps(numeric))
            invalid["nftables"][4]["rule"]["expr"][0]["match"]["right"] = invalid_right
            with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(invalid), "3070")
        extra = __import__("json").loads(__import__("json").dumps(numeric))
        extra["nftables"][4]["rule"]["expr"].append({"accept": None})
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(extra), "3070")
        extra_match = __import__("json").loads(__import__("json").dumps(numeric))
        extra_match["nftables"][4]["rule"]["expr"][0]["match"]["extra"] = True
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(extra_match), "3070")
        bool_counter = __import__("json").loads(__import__("json").dumps(good))
        bool_counter["nftables"][4]["rule"]["expr"][3]["counter"]["packets"] = True
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(bool_counter))
        numeric_text = text.replace('"system.slice/platinum-juicefs-mount.service"', '3070')
        with self.assertRaises(mod.Refuse): mod.verify_owned_text_listing(state, numeric_text)
        mod.verify_owned_text_listing(state, numeric_text, "3070")
        with self.assertRaises(mod.Refuse): mod.verify_owned_text_listing(state, numeric_text, "3071")
        malformed = __import__("json").loads(__import__("json").dumps(good))
        malformed["nftables"][4]["rule"]["expr"][0]["match"]["left"] = []
        with self.assertRaises(mod.Refuse): mod.verify_owned_listing(state, __import__("json").dumps(malformed))
        good["nftables"].append({"chain": {"family": "inet", "table": state["table"], "name": "foreign"}})
        with self.assertRaises(mod.Refuse):
            mod.verify_owned_listing(state, __import__("json").dumps(good))
        good["nftables"].pop()
        good["nftables"].append({"set": {"family": "inet", "table": state["table"], "name": "foreign"}})
        with self.assertRaises(mod.Refuse):
            mod.verify_owned_listing(state, __import__("json").dumps(good))
        good["nftables"].pop()
        good["nftables"].append({"table": {"family": "inet", "name": "other", "handle": 99}})
        with self.assertRaises(mod.Refuse):
            mod.verify_owned_listing(state, __import__("json").dumps(good))

    def test_changed_owned_base_chain_never_passes_structure_proof(self):
        state = {"table": "platinum_jfs_outage_" + "c" * 24,
                 "unit": {"ControlGroup": "/x"}, "ownership": []}
        listing = {"nftables": [
            {"table": {"family": "inet", "name": state["table"], "handle": 1}},
            {"chain": {"family": "inet", "table": state["table"], "name": "input", "hook": "input", "type": "filter", "prio": 0, "policy": "accept", "handle":2}},
            {"chain": {"family": "inet", "table": state["table"], "name": "output", "hook": "output", "type": "filter", "prio": -300, "policy": "accept", "handle":3}},
        ]}
        with self.assertRaises(mod.Refuse):
            mod.verify_owned_listing(state, __import__("json").dumps(listing))

    def test_lock_contention_has_a_finite_failure(self):
        old_state, old_timeout = mod.STATE, mod.LOCK_TIMEOUT
        with tempfile.TemporaryDirectory() as d:
            mod.STATE, mod.LOCK_TIMEOUT = pathlib.Path(d), 0
            with mock.patch.object(mod.fcntl, "flock", side_effect=BlockingIOError):
                with self.assertRaises(mod.Refuse):
                    with mod.Locked("d" * 24):
                        pass
            mod.STATE, mod.LOCK_TIMEOUT = old_state, old_timeout

    def test_timer_readback_requires_a_future_deadline_and_exact_retry_command(self):
        now, deadline = 100, 500
        mod.parse_timer_readback("ActiveState=active\n", "t 300\n", now, deadline)
        with self.assertRaises(mod.Refuse):
            mod.parse_timer_readback("ActiveState=active\n", "t 99\n", now, deadline)
        unit = mod.ROLLBACK_PREFIX + "e" * 24 + ".timer"
        object_path = "/org/freedesktop/systemd1/unit/platinum_2djuicefs_2doutage_2drollback_2d" + "e" * 24 + "_2etimer"
        self.assertEqual(mod.timer_object_path(f'o "{object_path}"\n', unit), object_path)
        with self.assertRaises(mod.Refuse):
            mod.timer_object_path('o "/org/freedesktop/systemd1/unit/other"\n', unit)
        exe, token = "/opt/platinum/verify/juicefs-outage-driver-a.py", "e" * 24
        good = ("ActiveState=inactive\nSubState=dead\nRestart=on-failure\nRestartUSec=1s\n"
                f"ExecStart={{ path={exe} ; argv[]={exe} rollback {token} ; ignore_errors=no ; }}\n")
        mod.parse_service_readback(good, exe, token)
        with self.assertRaises(mod.Refuse):
            mod.parse_service_readback(good.replace("rollback " + token, "status " + token), exe, token)
        with self.assertRaises(mod.Refuse):
            mod.parse_service_readback(good.replace("Restart=on-failure", "Restart=no"), exe, token)
        with self.assertRaises(mod.Refuse):
            mod.parse_service_readback(good + good.split("ExecStart=", 1)[1], exe, token)

    def test_schedule_never_overwrites_a_terminal_cancellation(self):
        token = "e" * 24
        state = {"token": token, "table": mod.table(token), "status": "prepared", "deadline_monotonic": 10**12,
                 "rollback_executable": {"path": "/immutable", "sha256": "a" * 64}}
        with tempfile.TemporaryDirectory() as d:
            old_state = mod.STATE; mod.STATE = pathlib.Path(d)
            try:
                mod.atomic_json(mod.state_path(token), {**state, "terminal_cancelled": True})
                with mock.patch.object(mod, "verify_installed_driver", return_value=state["rollback_executable"]), \
                     mock.patch.object(mod, "verified_system_binary", side_effect=lambda n: n), \
                     mock.patch.object(mod, "root_regular", return_value=None), \
                     mock.patch.object(mod, "run", side_effect=["", "ActiveState=active\n", 'o "/org/freedesktop/systemd1/unit/platinum_2djuicefs_2doutage_2drollback_2d' + token + "_2etimer\"\n", "t 999999999999999999\n", "ActiveState=inactive\nSubState=dead\nRestart=on-failure\nRestartUSec=1s\nExecStart={ path=/immutable ; argv[]=/immutable rollback " + token + " ; x=y ; }\n"]):
                    self.assertFalse(mod.schedule(state, 1))
                persisted = __import__("json").loads(mod.state_path(token).read_text())
                self.assertTrue(persisted["terminal_cancelled"])
                self.assertNotIn("timer", persisted)
            finally:
                mod.STATE = old_state

    def test_positive_nft_inventory_absence_is_idempotent_but_lookup_failure_is_not_absence(self):
        with mock.patch.object(mod, "run", return_value="table inet unrelated\n"):
            self.assertTrue(mod.nft_table_absent("nft", "platinum_jfs_outage_" + "f" * 24))
        with mock.patch.object(mod, "run", side_effect=mod.Refuse("netlink unavailable")):
            with self.assertRaises(mod.Refuse):
                mod.nft_table_absent("nft", "platinum_jfs_outage_" + "f" * 24)

    def test_existing_exact_table_name_is_a_collision_not_an_absence_proof(self):
        name = "platinum_jfs_outage_" + "f" * 24
        with mock.patch.object(mod, "run", return_value="table inet " + name + "\n"):
            self.assertFalse(mod.nft_table_absent("nft", name))

    def test_installer_is_content_addressed_exclusive_and_durable(self):
        installer = pathlib.Path(__file__).with_name("install-juicefs-outage-driver.sh").read_text()
        self.assertIn("os.O_EXCL", installer)
        self.assertIn("os.fsync(fd)", installer)
        self.assertIn("fsync_dir()", installer)
        self.assertNotIn('install -m 0700 -o root -g root "$src/verify/juicefs-outage-driver.py" "$target"', installer)


if __name__ == "__main__":
    unittest.main()
