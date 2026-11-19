"""Offline load-definition invariants; never starts a generator or touches a target."""
import copy
import json
import unittest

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

    def test_effective_pressure_not_labels_or_ignored_kwargs_defines_uniqueness(self):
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

    def test_lookup_and_paging_reject_unknown_ids_and_invalid_ranges(self):
        for bad in (None, "prod", "load-variations-v1-10752", "load-variations-v1--0001", "load-variations-v1-0"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                variations.get_variation(bad)
        for options in ({"start": -1}, {"stop": variations.PAYLOAD_COUNT + 1}, {"start": True},
                        {"start": 2, "stop": 1}, {"stop": 2.5}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                next(variations.iter_variations(**options))
        self.assertEqual(list(variations.iter_variations(start=2, stop=2)), [])

    def test_normalized_load_replay_preserves_pressure_tier_and_identity(self):
        for intensity, level in ((0.399, "knee"), (0.749, "large")):
            with self.subTest(intensity=intensity):
                first, _ = engine.validate({
                    "target": "lane", "load": [{"gen": "C1", "intensity": intensity}],
                }, planning=True)
                replay, _ = engine.validate(first, planning=True)
                self.assertEqual(first["load"][0]["level"], level)
                self.assertEqual(variations.payload_sha256(first), variations.payload_sha256(replay))

    def test_numeric_and_form_zero_rate_clamp_to_minimum_not_full_pressure(self):
        minimum, _ = engine.validate({
            "target": "lane", "load": [{"gen": "mix", "rate_x": 0.1}],
        }, planning=True)
        for value in (0, "0"):
            with self.subTest(value=value):
                clean, _ = engine.validate({
                    "target": "lane", "load": [{"gen": "mix", "rate_x": value}],
                }, planning=True)
                self.assertEqual(clean["load"][0]["rate_x"], 0.1)
                self.assertEqual(variations.payload_sha256(clean), variations.payload_sha256(minimum))

    def test_invalid_pressure_cannot_be_admitted_as_a_real_load(self):
        for gen, field in (("mix", "rate_x"), ("C1", "intensity")):
            for value in (True, float("nan"), float("inf"), float("-inf"), "not-a-number", {}):
                with self.subTest(gen=gen, value=value), self.assertRaises(engine.SpecError):
                    engine.validate({
                        "target": "lane", "load": [{"gen": gen, field: value}],
                    }, planning=True)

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
