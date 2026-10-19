"""Offline load-definition invariants; never starts a generator or touches a target."""
import copy
import inspect
import json
import unittest
from unittest import mock

import loadlab_engine as engine
import loadlab_variations as variations


class LoadVariationTests(unittest.TestCase):
    def test_full_lazy_space_has_10752_distinct_consumed_normalized_payloads(self):
        seen = set()
        total = 0
        for row in variations.iter_variations():
            spec = row["payload"]
            self.assertEqual(spec["target"], "lane")
            self.assertEqual(spec["template"], "pt-base")
            self.assertFalse(spec["dangerous"])
            self.assertEqual(len(spec["load"]), 2)
            self.assertLessEqual(len(spec["workflows"]), 3)
            self.assertLessEqual(spec["duration_s"], engine.MAX_DURATION_S)
            self.assertLessEqual(spec["warmup_s"], engine.MAX_WARMUP_S)
            self.assertEqual(spec["checks"], ["exec.rtt"])
            for item in spec["load"]:
                self.assertIn(item["gen"], ("C1", "C3", "C8", "C11"))
                self.assertNotIn(item["gen"], engine.DANGEROUS | engine.FAULTS)
                self.assertIn(item["level"], ("small", "knee"))
                self.assertEqual(engine.level_for("lane", item["intensity"]), item["level"])
            canonical = json.dumps(variations.executable_configuration(spec), sort_keys=True)
            self.assertNotIn(canonical, seen)
            seen.add(canonical)
            self.assertEqual(row["payload_sha256"], variations.payload_sha256(spec))
            self.assertEqual(row["provenance"]["review_status"], "generated-unreviewed")
            self.assertEqual(row["provenance"]["execution_status"], "not-observed")
            total += 1
        self.assertEqual(total, 6 * 4 * 16 * 4 * 7)
        self.assertEqual(total, variations.PAYLOAD_COUNT)
        self.assertGreaterEqual(total, 10001)
        self.assertEqual(variations.catalog()["planned_payloads"], total)

    def test_normalization_is_lazy_and_id_lookup_does_not_walk_predecessors(self):
        with mock.patch.object(engine, "validate", wraps=engine.validate) as normalize:
            iterator = variations.iter_variations()
            self.assertTrue(inspect.isgenerator(iterator))
            self.assertEqual(normalize.call_count, 0)
            first = next(iterator)
            self.assertEqual(normalize.call_count, 1)
            last = variations.get_variation(f"{variations.LOAD_SPACE_ID}-{variations.PAYLOAD_COUNT - 1:05d}")
            self.assertEqual(normalize.call_count, 2)
        self.assertNotEqual(first["payload_sha256"], last["payload_sha256"])
        self.assertEqual(first, variations.get_variation(first["id"]))
        self.assertEqual(last, next(variations.iter_variations(start=variations.PAYLOAD_COUNT - 1)))

    def test_levels_reach_real_aggressor_consumer_without_starting_it(self):
        # AggGen -> loadkit.aggressor -> registered Aggressor is the real path.
        # Construction alone does not create a box, run a round or resolve keys.
        for gid in ("C1", "C3", "C8", "C11"):
            observed = []
            for intensity in (0.2, 0.6):
                normalized, warnings = engine.validate({"target": "lane", "load": [{"gen": gid, "intensity": intensity}]})
                self.assertEqual(warnings, [])
                level = normalized["load"][0]["level"]
                generator = engine.AggGen(gid, None, [], level)
                self.assertEqual(generator.cm.a.intensity, level)
                observed.append(generator.cm.a.size(1, 2, 3))
            self.assertEqual(observed, [1, 2])

    def test_plateau_rounding_labels_and_ignored_kwargs_do_not_inflate_uniqueness(self):
        original = variations.get_variation(f"{variations.LOAD_SPACE_ID}-00000")["payload"]
        aliases = copy.deepcopy(original)
        aliases.update(label="another label", id="another ID", seed=99, ignored_resource_size=123)
        aliases["load"][0].update(intensity=0.31, ignored_rate=999)
        normalized, warnings = engine.validate(aliases)
        self.assertEqual(warnings, [])
        self.assertEqual(variations.payload_sha256(original), variations.payload_sha256(normalized))
        self.assertEqual(variations.payload_sha256(original), variations.payload_sha256(aliases))
        knee, _ = engine.validate({**original, "load": [{**item, "intensity": 0.6} for item in original["load"]]})
        self.assertNotEqual(variations.payload_sha256(original), variations.payload_sha256(knee))
        rounded, _ = engine.validate({**original, "load": [{**item, "intensity": 0.204} for item in original["load"]]})
        self.assertEqual([item["intensity"] for item in rounded["load"]], [0.2, 0.2])
        self.assertEqual(variations.payload_sha256(original), variations.payload_sha256(rounded))

    def test_payloads_are_independently_owned_and_range_guards_are_strict(self):
        row = variations.get_variation(f"{variations.LOAD_SPACE_ID}-00000")
        row["payload"]["load"].clear()
        row["provenance"]["generator_pair"].clear()
        again = variations.get_variation(row["id"])
        self.assertEqual(len(again["payload"]["load"]), 2)
        self.assertEqual(len(again["provenance"]["generator_pair"]), 2)
        for bad in (None, "prod", "load-variations-v1-10752", "load-variations-v1--0001", "load-variations-v1-0"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                variations.get_variation(bad)
        for options in ({"start": -1}, {"stop": variations.PAYLOAD_COUNT + 1}, {"start": True},
                        {"start": 2, "stop": 1}, {"stop": 2.5}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                next(variations.iter_variations(**options))
        self.assertEqual(list(variations.iter_variations(start=2, stop=2)), [])

    def test_consumed_journey_case_and_budget_policies_are_bound_in_payload_hash(self):
        import benchmark_plan

        original = next(iter(benchmark_plan.fixed_load_payloads(feature_ids=[]).values()))
        signature = variations.payload_sha256(original)
        mutations = {
            "journey_reps": lambda spec: spec["journey_reps"].update(W1=19),
            "case_set": lambda spec: spec["dynamic_cases"].update(case_set_id="another-bank"),
            "bank_hash": lambda spec: spec["dynamic_cases"].update(case_set_sha256="sha256:" + "0" * 64),
            "selection": lambda spec: spec["dynamic_cases"].update(selection="explicit", case_ids=["one-case"]),
            "case_deadline": lambda spec: spec["dynamic_cases"].update(per_case_s=599),
            "cleanup_deadline": lambda spec: spec["dynamic_cases"].update(cleanup_s=119),
            "request_deadline": lambda spec: spec["dynamic_cases"].update(request_timeout_s=299),
            "sandbox_budget": lambda spec: spec.update(case_sandbox_budget=76),
            "feature_profile": lambda spec: spec["benchmark_profile"].update(feature_ids=["files"]),
            "catalog_hash": lambda spec: spec["benchmark_profile"].update(catalog_sha256="0" * 64),
            "selection_signature": lambda spec: spec["benchmark_profile"].update(selection_signature="sha256:" + "0" * 64),
        }
        for name, mutation in mutations.items():
            changed = copy.deepcopy(original)
            mutation(changed)
            with self.subTest(name=name):
                self.assertNotEqual(signature, variations.payload_sha256(changed))
        aliases = copy.deepcopy(original)
        aliases["dynamic_cases"].update(ignored_seed=123, case_ids=["ignored-under-selection-all"])
        aliases["benchmark_profile"].update(label="ignored display metadata")
        aliases["journey_reps"]["W16"] = 20  # Not one of this payload's victims.
        self.assertEqual(signature, variations.payload_sha256(aliases))


if __name__ == "__main__":
    unittest.main()
