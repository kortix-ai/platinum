"""ops.alert_cron_reuses_slow_checks judges alert-cron's own journal lines and alert state.

The CP shell is faked with the output the check's script prints on a lane CP: the two runs' journal
lines (alert-cron.ts 'checks took', 'slow checks not sent', 'metrics= ... failed=N/M') and the
alert.last_good_metrics rows after each run.
"""
import json
import unittest
from unittest.mock import patch

import checks_alert_cron as c
from core import Fail, REGISTRY, Skip

T1, T2 = 1794528000000, 1794528006000          # run 2 comes 6 s after run 1
SLOW_LINE = ("[alert-cron] slow checks not sent, measured every 300 s: billingUnsettledStorageSec=0 (6 s old), "
             "billingSampleCeilingPct=0 (6 s old), segmentInvariantBreaches=0 (6 s old)")


def lg(at_slow, at_other):
    d = {k: {"v": 0, "at": at_slow} for k in c.SLOW}
    d.update({k: {"v": 0, "at": at_other} for k in c.EVERY_RUN})
    return json.dumps(d)


def took(reused, secs="1.2"):
    tail = f", {reused} slow check(s) reused" if reused is not None else ""
    return f"[alert-cron] checks took {secs} s of 40 s, 4 at a time{tail}; slowest: segmentInvariantBreaches=0.4s"


def output(run1=None, run2=None, lg1=None, lg2=None, snap="2", restored="2"):
    run1 = run1 if run1 is not None else ["[alert-cron] failed=0/69", took(0)]
    run2 = run2 if run2 is not None else ["[alert-cron] failed=0/69", took(3), SLOW_LINE]
    lines = [f"== SNAP_N {snap}", "== RUN1", *run1, f"== LG1 {lg1 or lg(T1, T1)}",
             "== RUN2", *run2, f"== LG2 {lg2 or lg(T1, T2)}", f"== RESTORED_N {restored}"]
    return "\n".join(lines) + "\n"


class Meta:
    def __init__(self):
        self.name, self.api, self.meta = "lane", "http://78.232.61.154:3000", {"cp_unit": "platinum-lane-cp"}


class Ctx:
    def __init__(self):
        self.t, self.metrics = Meta(), {}

    def metric(self, k, v):
        self.metrics[k] = v


class AlertCronCheck(unittest.TestCase):
    def run_check(self, out, code=0, api=None):
        ctx = Ctx()
        if api:
            ctx.t.api = api
        seen = {}

        def shell(ctx, script, timeout=300):
            seen["script"] = script
            return code, out, ""
        with patch.object(c, "_cp_shell", shell):
            c.alert_cron_reuses_slow_checks(ctx)
        return ctx, seen

    def test_registered_heavy_correctness(self):
        chk = REGISTRY["ops.alert_cron_reuses_slow_checks"]
        self.assertEqual((chk.kind, chk.cost), ("correctness", "heavy"))

    def test_reuse_passes_and_reports(self):
        ctx, seen = self.run_check(output())
        self.assertEqual(ctx.metrics, {"checks_total": 69, "run1_checks_s": 1.2, "run2_checks_s": 1.2, "run1_failed": 0, "run2_failed": 0,
                                       "run2_slow_reused": 3})
        self.assertIn("UNIT=platinum-lane-cp\n", seen["script"])           # meta.cp_unit picks the unit
        for off in ("-u PT_ALERT_WEBHOOK_URL", "-u PT_SENTRY_DSN", "PT_SENTRY_ENV=giga-check"):
            self.assertIn(off, seen["script"])         # no delivery path, no inference probes

    def test_code_without_reuse_fails(self):
        # main before #3302: 'checks took X s of 40 s, 4 at a time; slowest: ...', every check every run.
        out = output(run1=["[alert-cron] failed=0/68", took(None)], run2=["[alert-cron] failed=0/68", took(None)])
        with self.assertRaisesRegex(Fail, "sends every check on every run"):
            self.run_check(out)

    def test_a_check_that_does_not_answer_fails(self):
        with self.assertRaisesRegex(Fail, r"run 1: 2/69 alert-cron checks did not answer"):
            self.run_check(output(run1=["[alert-cron] failed=2/69", took(0)]))

    def test_second_run_that_sends_the_slow_checks_again_fails(self):
        with self.assertRaisesRegex(Fail, "run 2 reused 0 slow check"):
            self.run_check(output(run2=["[alert-cron] failed=0/69", took(0)]))

    def test_reused_value_that_moves_its_time_fails(self):
        with self.assertRaisesRegex(Fail, "moved its measured time"):
            self.run_check(output(lg2=lg(T2, T2)))

    def test_every_run_check_not_measured_again_fails(self):
        with self.assertRaisesRegex(Fail, "did not measure billingUnsettledComputeSec again"):
            self.run_check(output(lg2=lg(T1, T1)))

    def test_state_not_restored_fails(self):
        with self.assertRaisesRegex(Fail, "were not restored"):
            self.run_check(output(restored="9"))

    def test_fatal_run_fails(self):
        with self.assertRaisesRegex(Fail, "alert-cron died"):
            self.run_check(output(run1=["[alert-cron] fatal: PostgresError: relation does not exist"]))

    def test_no_deployed_cron_skips(self):
        with self.assertRaises(Skip):
            self.run_check("NOCRON unit=platinum-bench-cp wd= bun=\n")

    def test_never_on_platinum_dev(self):
        with self.assertRaises(Skip):
            self.run_check(output(), api="https://api.platinum.dev")

    def test_shell_failure_fails(self):
        with self.assertRaisesRegex(Fail, "exited 255"):
            self.run_check("", code=255)


class GuestEvidenceCheck(unittest.TestCase):
    def test_registered_and_runs_the_deployed_adapter(self):
        ctx = Ctx()
        ctx.t.meta['lane'] = True
        ctx.req = lambda *a: (200, {}, 1)
        seen = []
        def shell(ctx, script, timeout=300):
            seen.append(script)
            return 0, 'GUEST_EVIDENCE_PASS\n', ''
        with patch.object(c, '_cp_shell', shell):
            c.guest_unreachable_evidence(ctx)
        self.assertEqual(ctx.metrics, {'evidence_probe_pass': 1})
        self.assertIn('pg.begin', seen[0])
        self.assertIn('throw rollback', seen[0])
        self.assertIn('-u PT_SENTRY_DSN', seen[0])
        self.assertIn("readConfig({ PT_ENV: 'production' })", c._GUEST_EVIDENCE_TS)
        self.assertEqual(REGISTRY['ops.guest_unreachable_evidence'].kind, 'correctness')

    def test_the_script_survives_systemd_run_variable_expansion(self):
        # systemd-run turns ${x} in its arguments into the (unset) environment variable x; the script's own template
        # literals must reach bun as written, so every `$` goes in as `$$` (systemd's literal dollar).
        ctx = Ctx()
        ctx.t.meta['lane'] = True
        ctx.req = lambda *a: (200, {}, 1)
        seen = []
        def shell(ctx, script, timeout=300):
            seen.append(script)
            return 0, 'GUEST_EVIDENCE_PASS\n', ''
        with patch.object(c, '_cp_shell', shell):
            c.guest_unreachable_evidence(ctx)
        ts = seen[0][seen[0].index(' -e ') + 4:]
        self.assertIn('$${sandboxId}', ts)
        self.assertIn('$${sql.json(value)}', ts)
        self.assertNotRegex(ts.replace('$$', ''), r'\$\{')

    def test_no_pass_marker_is_failure_and_shared_targets_are_refused(self):
        ctx = Ctx()
        ctx.t.meta['lane'] = True
        ctx.req = lambda *a: (200, {}, 1)
        with patch.object(c, '_cp_shell', return_value=(1, '', '')):
            with self.assertRaises(Fail):
                c.guest_unreachable_evidence(ctx)
        for api in ('https://api-dev.platinum.dev', 'https://api.platinum.dev'):
            ctx.t.api = api
            with self.assertRaises(Skip):
                c.guest_unreachable_evidence(ctx)


class DenialEvidence(unittest.TestCase):
    def test_denial_probe_is_registered_and_passes_only_on_marker(self):
        ctx = Ctx()
        ctx.t.meta['lane'] = True
        ctx.req = lambda *a: (200, {}, 1)
        seen = []
        def shell(ctx, script, timeout=300):
            seen.append(script)
            return 0, 'DENIAL_EVIDENCE_PASS\n', ''
        with patch.object(c, '_cp_shell', shell):
            c.user_denied_evidence(ctx)
        self.assertEqual(ctx.metrics, {'denial_evidence_probe_pass': 1})
        self.assertEqual(REGISTRY['ops.user_denied_evidence'].kind, 'correctness')
        self.assertIn('throw rollback', seen[0])
        self.assertIn('-u PT_SENTRY_DSN', seen[0])
        ts = seen[0][seen[0].index(' -e ') + 4:]
        self.assertNotRegex(ts.replace('$$', ''), r'\$\{')
        with patch.object(c, '_cp_shell', return_value=(0, '', '')):
            with self.assertRaises(Fail):
                c.user_denied_evidence(ctx)
        for api in ('https://api-dev.platinum.dev', 'https://api.platinum.dev'):
            ctx.t.api = api
            with self.assertRaises(Skip):
                c.user_denied_evidence(ctx)


if __name__ == "__main__":
    unittest.main()


class DbCapacity(unittest.TestCase):
    def ctx(self):
        ctx = Ctx()
        ctx.t.meta['lane'] = True
        ctx.req = lambda *a: (200, {}, 1)
        return ctx

    def test_registered_and_passes_on_the_marker_with_the_lane_database_counts(self):
        ctx, seen = self.ctx(), []
        def shell(ctx, script, timeout=300):
            seen.append(script)
            return 0, 'DB_CAPACITY_PASS used=12 usable=97\n', ''
        with patch.object(c, '_cp_shell', shell):
            c.db_capacity_alerts(ctx)
        self.assertEqual(ctx.metrics, {'db_used_connections': 12, 'db_usable_connections': 97})
        self.assertEqual(REGISTRY['ops.db_capacity_alerts'].kind, 'correctness')
        self.assertIn('pg.begin', seen[0])
        self.assertIn('throw rollback', seen[0])
        self.assertIn('-u PT_ALERT_WEBHOOK_URL -u PT_SENTRY_DSN', seen[0])
        # Every template literal of the probe reaches bun as written through systemd-run.
        ts = seen[0][seen[0].index(' -e ') + 4:]
        self.assertNotRegex(ts.replace('$$', ''), r'\$\{')

    def test_a_failed_probe_fails_with_its_output_and_shared_targets_are_refused(self):
        ctx = self.ctx()
        with patch.object(c, '_cp_shell', return_value=(0, 'FAILED Error: connections alert undefined\n', '')):
            with self.assertRaisesRegex(Fail, 'connections alert'):
                c.db_capacity_alerts(ctx)
        with patch.object(c, '_cp_shell', return_value=(1, '', '')):
            with self.assertRaises(Fail):
                c.db_capacity_alerts(ctx)
        for api in ('https://api-dev.platinum.dev', 'https://api.platinum.dev'):
            ctx.t.api = api
            with self.assertRaises(Skip):
                c.db_capacity_alerts(ctx)
        off_lane = Ctx()
        with self.assertRaises(Skip):
            c.db_capacity_alerts(off_lane)
