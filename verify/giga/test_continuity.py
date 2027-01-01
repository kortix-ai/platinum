"""Offline continuity oracles: exercise actual samplers and graders, never a live platform.

Run from verify/giga: python3 -m unittest test_continuity
"""
import copy
import importlib
import hashlib
import io
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import checks_continuity as cc
import core
import loadlab_engine as eng
import report


OK, SLOW, BROKE, UNKNOWN, NA = "✓", "~", "✗", "?", "—"


def context():
    return SimpleNamespace(t=core.Target(name="offline", api="https://unit.invalid", key="unused"), run_id="offline")


def terminal():
    victim = cc.Terminal(context())
    victim.sent, victim.got, victim.send_err = {}, {}, []
    victim.attempted, victim.echo_err, victim.wrote, victim.shed = {}, [], {}, {}
    victim.buf, victim.last_echo = "", -1
    victim.follow = cc._Follow(victim.c, "offline", "p_offline", victim._on_data, victim.stop)
    return victim


def logs():
    victim = cc.LogStream(context())
    victim.lines, victim.order_err, victim.buf = [], [], ""
    victim.follow = cc._Follow(victim.c, "offline", "p_offline", victim._on_data, victim.stop)
    return victim


def preview():
    victim = cc.Preview(context())
    victim.url, victim.mark = "https://unit.invalid", "unique-app"
    victim.http = [(10.1, 10.11, True, 200, 10), (10.3, 10.31, True, 200, 10)]
    victim.ws = {k: [(10.1, True, 5, None), (10.3, True, 5, None)] for k in range(4)}
    victim.closes = []
    return victim


def rep(cont=None, **kwargs):
    return {"status": "pass", "steps": {}, **({"cont": cont} if cont is not None else {}), **kwargs}


def wire(event, data, seq=1):
    return f"event: {event}\r\nid: {seq}\r\ndata: {json.dumps(data)}\r\n\r\n".encode()


def stdout(text, offset, dropped=0):
    return {"type": "stdout", "data": text, "encoding": "utf8", "offset": offset, "dropped": dropped}


def feed(victim, data, t=10.2):
    with patch.object(cc.time, "time", return_value=t):
        victim.follow._read_response(io.BytesIO(data))


class DormantWindowServer:
    """Loopback protocol fixture, not proof that a real VM remains frozen."""
    def __init__(self, clock):
        self.clock, self.payload = clock, b"owned idle state marker"
        self.states, self.trace = {}, []
        self.stop_requested, self.confirm_stop = threading.Event(), threading.Event()
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def handle_request(self):
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
                owner.trace.append((self.command, self.path, owner.clock[0]))
                parts = self.path.strip("/").split("/")
                sid = parts[2]
                if self.command == "GET":
                    if owner.states[sid] == "stopping":
                        owner.stop_requested.set()
                        if not owner.confirm_stop.wait(3):
                            raise RuntimeError("offline stopped-state confirmation gate was not released")
                        owner.states[sid] = "stopped"
                    value = {"id": sid, "state": owner.states[sid]}
                elif self.command == "DELETE":
                    owner.states.pop(sid, None)
                    value = {}
                elif parts[-1] in ("stop", "start"):
                    owner.states[sid] = "stopping" if parts[-1] == "stop" else "running"
                    value = {"id": sid, "state": owner.states[sid]}
                else:
                    command = body["cmd"]
                    stdout = (hashlib.sha256(owner.payload).hexdigest() + "  /dev/shm/giga\n"
                              if "sha256sum" in command else "alive\n" if "kill -0" in command
                              else f"{owner.clock[0]}\n" if command == "date +%s.%N" else "")
                    value = {"result": {"stdout": stdout, "exit_code": 0}}
                payload = json.dumps(value).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

            do_GET = do_POST = do_DELETE = handle_request

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.serving = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.serving.start()

    def context(self):
        target = core.Target("loopback", f"http://127.0.0.1:{self.server.server_port}", "fixture-only")
        return core.Ctx(target, "dormant-window")

    def make(self, ctx):
        ctx.reserve()
        sid = f"sbx_idle_{len(self.states)}"
        self.states[sid] = "running"
        ctx.adopt(sid)
        return sid

    def arm(self, _ctx, _sid, _mb):
        return hashlib.sha256(self.payload).hexdigest(), "123"

    def close(self):
        self.confirm_stop.set()
        self.server.shutdown()
        self.server.server_close()
        self.serving.join(3)


class DormantWindowOracle(unittest.TestCase):
    def test_actual_stop_confirmation_and_post_load_state_oracle_bracket_stress(self):
        import checks_flows as fl
        for corrupt in (False, True):
            with self.subTest(corrupt=corrupt), tempfile.TemporaryDirectory() as root, patch.object(eng, "ROOT", root):
                clock = [90.0]
                server = DormantWindowServer(clock)
                idle = cc.IdleBoxes(server.context(), 1 if corrupt else 3)
                request = {"target": "lane", "duration_s": 30, "warmup_s": 0, "reps": 3,
                           "workflows": ["W16"], "checks": [], "load": [], "recovery_s": 0}
                run = eng.Run(request, "dormant-window")
                run.t_run0, run.t_run1 = 100, 130
                errors = []

                def setup():
                    try:
                        idle.setup()
                    except Exception as exc:
                        errors.append(exc)

                worker = threading.Thread(target=setup, daemon=True)
                try:
                    with patch.object(fl, "make", side_effect=server.make), \
                         patch.object(cc.lk, "arm_state", side_effect=server.arm), \
                         patch.object(cc.time, "time", side_effect=lambda: clock[0]):
                        worker.start()
                        self.assertTrue(server.stop_requested.wait(3), "stop never reached real state confirmation")
                        self.assertFalse(idle.stopped_at, "stop initiation is not stopped-state confirmation")
                        clock[0] = 95.0
                        server.confirm_stop.set()
                        worker.join(3)
                        self.assertFalse(worker.is_alive())
                        self.assertEqual(errors, [])
                        self.assertEqual(set(idle.stopped_at.values()), {95})
                        self.assertEqual(set(server.states.values()), {"stopped"})
                        if corrupt:
                            server.payload = b"changed idle state marker"
                        clock[0] = 135.0
                        run.ep_reps = {"W16": idle.finish()}
                        summary = run._summary(cc, {"W16": {"_reps": 3, "resume": 1000}},
                                               {}, {}, {"leaked": 0}, None)
                        eng.apply_verdict(summary, request, "done")
                        run._giga_rows(summary)
                    for observation in run.ep_reps["W16"]:
                        self.assertEqual(observation["t"], [95, 135])
                        self.assertEqual(observation["resume_started_at"], 135)
                        self.assertEqual(observation["actual_completed_at"], 135)
                        self.assertEqual(observation["observation_scope"], "dormant_window")
                        self.assertEqual(observation["status"], "fail" if corrupt else "pass")
                    self.assertEqual(summary["grades"]["W16"], BROKE if corrupt else OK)
                    self.assertEqual(summary["verdict"], "FAIL" if corrupt else "PASS")
                    starts = [timestamp for method, path, timestamp in server.trace if path.endswith("/start")]
                    self.assertEqual(starts, [135] * (1 if corrupt else 3))
                    if corrupt:
                        self.assertTrue(core.is_state_loss(run.ep_reps["W16"][0]))
                        self.assertEqual(summary["state_loss"], 1)
                    else:
                        measured = summary["evidence"]["workflows"]["W16"]["repetitions"]
                        self.assertEqual([row["observation_scope"] for row in measured], ["dormant_window"] * 3)
                        with open(run.rd.path("giga.jsonl")) as source:
                            receipt = next(row for row in map(json.loads, source) if row.get("check") == "loadlab.workflow.W16")
                        self.assertEqual(receipt["status"], "pass")
                finally:
                    server.confirm_stop.set()
                    worker.join(3)
                    idle.teardown()
                    server.close()
                    run.rd.close()


    def test_missing_misordered_or_wrong_kind_dormancy_stays_unqualified(self):
        request = {"duration_s": 30, "reps": 3, "workflows": ["W16"], "checks": [], "load": []}
        observation = {"status": "pass", "grade": OK, "observation_scope": "dormant_window",
                       "t": [95, 135], "resume_started_at": 135, "actual_completed_at": 135}
        healthy = {"grades": {"W16": OK}, "why": {}, "rep_grades": {"W16": [OK] * 3},
                   "baselines": {"W16": {"_reps": 3, "resume": 1000}}, "checks": {},
                   "load": {"generators": {}}, "cleanup": {"leaked": 0},
                   "running_s": 30, "running_window": [100, 130],
                   "evidence": {"workflows": {"W16": {"kind": "window",
                       "repetitions": [copy.deepcopy(observation) for _ in range(3)]}}}}
        changes = ({"observation_scope": None}, {"t": None}, {"t": [101, 135]},
                   {"t": [95, float("nan")]}, {"resume_started_at": None}, {"resume_started_at": True},
                   {"resume_started_at": 129}, {"actual_completed_at": None},
                   {"actual_completed_at": "135"}, {"actual_completed_at": 134}, {"t": [95, 136]})
        for change in changes:
            with self.subTest(change=change):
                summary = copy.deepcopy(healthy)
                summary["evidence"]["workflows"]["W16"]["repetitions"][0].update(change)
                eng.apply_verdict(summary, request, "done")
                self.assertEqual(summary["grades"]["W16"], OK)
                self.assertEqual(summary["verdict"], "INVALID")
                self.assertIn("workflow_timing_unproven", {reason["code"] for reason in summary["verdict_reasons"]})
        forged = copy.deepcopy(healthy)
        for key in ("grades", "rep_grades", "baselines"):
            forged[key]["W1"] = forged[key].pop("W16")
        forged["evidence"]["workflows"]["W1"] = forged["evidence"]["workflows"].pop("W16")
        eng.apply_verdict(forged, {**request, "workflows": ["W1"]}, "done")
        self.assertEqual(forged["verdict"], "INVALID", "the evidence's claimed kind cannot override ROWS")
        failed = copy.deepcopy(healthy)
        failed.update(grades={"W16": BROKE}, baselines={})
        failed["evidence"]["workflows"]["W16"]["repetitions"][0].update(
            status="fail", grade=BROKE, observation_scope=None, t=None)
        eng.apply_verdict(failed, request, "done")
        self.assertEqual(failed["verdict"], "FAIL", "historical or untimed observed failure remains a failure")


class Grading(unittest.TestCase):
    def test_w12_actual_timing_keys_and_one_slow_wake(self):
        # Recorded failure ll-20261018T144111-84c1: one 63s wake among two fast ones.
        c0 = rep(steps={"idle_to_autostop": 70100, "wake_on_edge_request": 604, "_wall": 73000})
        base = cc.baseline([copy.deepcopy(c0) for _ in range(3)], row="W12")
        self.assertEqual(base["_reps"], 3)
        repetitions = [rep(steps={"idle_to_autostop": 70140, "wake_on_edge_request": wake, "_wall": 135241})
                       for wake in (62635, 590, 578)]
        graded = [dict(zip(("grade", "why"), cc.grade_rep("W12", r, base)[:2])) for r in repetitions]
        self.assertEqual([r["grade"] for r in graded], [SLOW, OK, OK])
        self.assertEqual(cc.grade_cell(graded), SLOW)
        self.assertTrue(any("wake_on_edge_request 62635 ms vs C0 604 ms" in s for s in graded[0]["why"]))

    def test_incomplete_repetitions_never_dilute_failure_or_turn_green(self):
        for grades in ([], [OK], [OK, OK], [OK, OK, NA], [NA] * 3, [OK, UNKNOWN, SLOW]):
            with self.subTest(grades=grades):
                self.assertEqual(cc.grade_cell([{"grade": g} for g in grades]), UNKNOWN)
        self.assertEqual(cc.grade_cell([{"grade": OK}] * 3, required_reps=4), UNKNOWN)
        self.assertEqual(cc.grade_cell([{"grade": BROKE}, {"grade": NA}]), BROKE)
        self.assertEqual(cc.grade_cell([{"grade": SLOW}, {"grade": OK}, {"grade": OK}]), SLOW)
        self.assertEqual(cc.grade_cell([{"grade": OK}] * 3), OK)

    def test_missing_or_legacy_baseline_and_changed_step_keys_are_unproven(self):
        r = rep(steps={"wake_on_edge_request": 62635})
        for base in ({}, {"wake_on_edge_request": 604}, {"_reps": 3, "old_wake_name": 604}):
            with self.subTest(base=base):
                self.assertEqual(cc.grade_rep("W12", r, base)[0], UNKNOWN)
        self.assertEqual(cc.grade_rep("W12", rep(status="fail", detail="wake: 502"), {})[0], BROKE)
        self.assertEqual(cc.grade_rep("W12", rep(status="error", detail="sampler exception"), {})[0], UNKNOWN)

    def test_noise_floor_and_zero_baseline_are_compared_not_ignored(self):
        base = {"_reps": 3, "wake_on_edge_request": 40}
        self.assertEqual(cc.grade_rep("W12", rep(steps={"wake_on_edge_request": 100}), base)[0], OK)
        self.assertEqual(cc.grade_rep("W12", rep(steps={"wake_on_edge_request": 400}),
                                     {"_reps": 3, "wake_on_edge_request": 0})[0], SLOW)

    def test_untimed_and_nonfinite_workflows_are_not_successes(self):
        for steps in ({}, {"wake": None}, {"wake": float("nan")}, {"wake": -1}):
            with self.subTest(steps=steps):
                self.assertEqual(cc.grade_rep("W12", rep(steps=steps), {"_reps": 3, "wake": 100})[0], UNKNOWN)
        c0 = rep(steps={"_wall": 100})
        base = cc.baseline([c0] * 3, row="W13")
        self.assertEqual(cc.grade_rep("W13", rep(steps={"_wall": 500}), base)[0], SLOW)

    def test_baseline_requires_all_repetitions_correct_with_full_coverage(self):
        victim = preview()
        healthy = rep(victim.slice(10, 10.5))
        self.assertTrue(cc.baseline([healthy] * 3, row="W6"))
        self.assertEqual(cc.baseline([healthy] * 2, row="W6"), {})
        self.assertEqual(cc.baseline([healthy] * 3, row="W6", required_reps=4), {})
        for change in ({"wrong": ["wrong app"]}, {"max_gap_ms": 2001}, {"n": 0},
                       {"ws_samples": {0: 1, 1: 1, 2: 1}}, {"lat": {"n": 0, "p99": None}}):
            bad = copy.deepcopy(healthy)
            bad["cont"].update(change)
            with self.subTest(change=change):
                self.assertEqual(cc.baseline([healthy, bad, healthy], row="W6"), {})
        bad = copy.deepcopy(healthy)
        bad["status"] = "skip"
        self.assertEqual(cc.baseline([healthy, bad, healthy, healthy], row="W6"), {})

    def test_one_argument_baseline_does_not_misidentify_an_untimed_terminal_as_logs(self):
        v = terminal()
        v.sent = v.attempted = {0: 10.1}
        v._on_data(10.2, "E:0\n")
        measured = rep(v.slice(10, 10.5))
        self.assertTrue(cc.baseline([measured] * 3))
        measured["cont"]["lat"] = None
        self.assertEqual(cc.baseline([measured] * 3), {})

    def test_no_samples_or_missing_channel_cannot_pass_even_a_short_window(self):
        for row, victim in (("W5", terminal()), ("W6", preview()), ("W7", logs())):
            if row == "W6":
                victim.http, victim.ws = [], {k: [] for k in range(4)}
            measured = rep(victim.slice(10, 10.5))
            with self.subTest(row=row):
                self.assertEqual(cc.grade_rep(row, measured, {"_reps": 3})[0], UNKNOWN)
        victim = preview()
        del victim.ws[3]
        self.assertEqual(cc.grade_rep("W6", rep(victim.slice(10, 10.5)),
                                     {"_reps": 3, "_lat_p99": 10, "_ws_p99": 5})[0], UNKNOWN)


class TerminalOracle(unittest.TestCase):
    def test_chunked_lines_are_consumed_once_and_input_echo_is_not_app_output(self):
        v = terminal()
        v.sent = v.attempted = {0: 10.1, 1: 10.3}
        v._on_data(10.15, "0\r\nE:")
        v._on_data(10.2, "0\r\n")
        v._on_data(10.4, "1\r\nE:1\r\n")
        self.assertEqual(v.got, {0: 10.2, 1: 10.4})
        self.assertEqual(v.slice(10, 10.5)["wrong"], [])
        measured = rep(v.slice(10, 10.5))
        self.assertEqual(cc.grade_rep("W5", measured, cc.baseline([measured] * 3, row="W5"))[0], OK)

    def test_wrong_untyped_duplicate_and_reordered_echoes_fail(self):
        for text in ("E:garbage\n", "E:9\n", "E:0\nE:0\n", "E:1\nE:0\n"):
            v = terminal()
            v.sent = v.attempted = {0: 10.1, 1: 10.15}
            v._on_data(10.2, text)
            with self.subTest(text=text):
                self.assertEqual(cc.grade_rep("W5", rep(v.slice(10, 10.5)), {})[0], BROKE)

    def test_missing_line_fails_even_while_other_echoes_keep_arriving(self):
        v = terminal()
        v.sent = v.attempted = {n: 10.1 + n * 0.2 for n in range(6)}
        for n, t in v.sent.items():
            if n != 1:
                v._on_data(t + 0.01, f"E:{n}\n")
        measured = v.slice(10, 11.8)
        self.assertLess(measured["max_gap_ms"], 1000)
        self.assertTrue(any("never echoed" in s for s in measured["wrong"]))
        self.assertEqual(cc.grade_rep("W5", rep(measured), {})[0], BROKE)

    def test_late_echo_cannot_fill_a_finished_slice_or_hide_trailing_silence(self):
        v = terminal()
        v.sent = v.attempted = {0: 10.1, 1: 10.3}
        v._on_data(10.2, "E:0\n")
        v._on_data(12.1, "E:1\n")
        measured = v.slice(10, 12)
        self.assertEqual(measured["lat"]["n"], 1)
        self.assertEqual(measured["max_gap_ms"], 1800)
        self.assertEqual(cc.grade_rep("W5", rep(measured), {})[0], BROKE)


class StreamOracle(unittest.TestCase):
    def test_number_gaps_duplicates_reordering_and_malformed_lines_fail(self):
        for text in ("L 0\nL 2\n", "L 0\nL 0\n", "L 1\nL 0\n", "L garbage\n"):
            v = logs()
            v._on_data(10.2, text)
            with self.subTest(text=text):
                self.assertEqual(cc.grade_rep("W7", rep(v.slice(10, 10.5)), {})[0], BROKE)

    def test_trailing_silence_is_measured_and_healthy_log_baseline_has_provenance(self):
        v = logs()
        v._on_data(10.1, "L 0\n")
        v._on_data(10.2, "L 1\n")
        healthy = rep(v.slice(10, 10.5))
        base = cc.baseline([healthy] * 3, row="W7")
        self.assertEqual(base, {"_reps": 3})
        self.assertEqual(cc.grade_rep("W7", healthy, base)[0], OK)
        silent = rep(v.slice(10, 12))
        self.assertEqual(silent["cont"]["max_gap_ms"], 1800)
        self.assertEqual(cc.grade_rep("W7", silent, {})[0], BROKE)
        self.assertEqual(cc.baseline([silent] * 3, row="W7"), {})

    def test_reconnect_restarts_event_ids_but_keeps_stdout_cursor(self):
        v = logs()
        first = wire("stdout", stdout("L 0\n", 4)) + wire("end", {"stdout_offset": 4}, 2)
        second = wire("stdout", stdout("L 1\n", 8)) + wire("end", {"stdout_offset": 8}, 2)
        responses = [io.BytesIO(first), io.BytesIO(second)]

        class Response:
            def __init__(self, data, last):
                self.data, self.last = data, last
            def __enter__(self):
                return self.data
            def __exit__(self, *args):
                if self.last:
                    v.stop.set()

        with patch.object(cc.urllib.request, "urlopen", side_effect=[Response(responses[0], False), Response(responses[1], True)]) as opened:
            with patch.object(cc.time, "time", return_value=10.2):
                v.follow.run()
        self.assertIn("stdout_offset=4", opened.call_args_list[1].args[0].full_url)
        self.assertEqual(v.follow.offset, 8)
        self.assertEqual([n for _, n in v.lines], [0, 1])
        self.assertEqual(v.follow.issues(10, 10.5), [])

    def test_sse_offset_sequence_drop_and_payload_corruption_are_failures(self):
        cases = [wire("stdout", stdout("L 0\n", 4)) + wire("stdout", stdout("L 1\n", 9), 2),
                 wire("stdout", stdout("L 0\n", 4)) + wire("stdout", stdout("L 1\n", 4), 2),
                 wire("stdout", stdout("L 0\n", 4)) + wire("stdout", stdout("L 1\n", 8), 3),
                 wire("stdout", stdout("L 0\n", 6, dropped=2)),
                 wire("stdout", stdout("wrong\n", 6)),
                 b"event: stdout\nid: 1\ndata: not-json\n\n",
                 b"event: stdout\nid: 1\ndata: {}"]
        for data in cases:
            v = logs()
            feed(v, data)
            with self.subTest(data=data):
                measured = rep(v.slice(10, 10.5))
                self.assertEqual(cc.grade_rep("W7", measured, {})[0], BROKE)
                self.assertEqual(cc.baseline([measured] * 3, row="W7"), {})

    def test_offsets_count_utf8_bytes_and_issues_are_slice_local_for_both_followers(self):
        for v in (logs(), terminal()):
            feed(v, wire("stdout", stdout("é", 2)))
            self.assertEqual(v.follow.offset, 2)
            self.assertEqual(v.follow.issues(10, 10.5), [])
            feed(v, wire("stdout", stdout("", 4, dropped=2)), t=11.2)
            self.assertTrue(v.follow.issues(11, 11.5))
            self.assertEqual(v.follow.issues(10, 10.5), [])
            self.assertEqual(cc.grade_rep(v.row, rep(v.slice(11, 11.5)), {})[0], BROKE)

    def test_early_process_exit_is_an_interruption_even_with_a_short_silence(self):
        v = logs()
        feed(v, wire("stdout", stdout("L 0\n", 4)) + wire("exit", {"exit_code": 0}, 2))
        self.assertTrue(v.follow.exited)
        self.assertEqual(cc.grade_rep("W7", rep(v.slice(10, 10.5)), {})[0], BROKE)


class Socket:
    status = 101
    def __init__(self, frames, stop=None, accepted=True):
        self.frames, self.stop, self.accepted = iter(frames), stop, accepted
        self.sent, self.closed = [], False
    def accept_ok(self):
        return self.accepted
    def send(self, data, op=1):
        self.sent.append((data, op))
    def recv(self):
        frame = next(self.frames)
        if self.stop and frame[0] not in (9, 10):
            self.stop.set()
        return frame
    def close(self):
        self.closed = True
        if self.stop:
            self.stop.set()


class PreviewOracle(unittest.TestCase):
    def test_ping_pong_are_not_echoes_and_close_is_not_wrong_data(self):
        ws = Socket([(9, b"ping"), (10, b"pong"), (1, b"0:0")])
        self.assertEqual(cc.Preview._echo(ws, b"0:0"), b"0:0")
        self.assertEqual(ws.sent, [(b"0:0", 1), (b"ping", 10)])
        with self.assertRaises(cc._Closed) as raised:
            cc.Preview._echo(Socket([(8, (1012).to_bytes(2, "big") + b"restart")]), b"0:0")
        self.assertEqual(raised.exception.code, 1012)

    def test_wrong_payload_and_invalid_opcode_fail_the_real_worker(self):
        for frame in ((1, b"wrong"), (0, b"0:0"), (3, b"0:0")):
            v = preview()
            ws = Socket([frame], v.stop)
            v.nw = SimpleNamespace(_WS=lambda *args, **kwargs: ws)
            with patch.object(cc.time, "time", return_value=10.25):
                v._ws_worker(0)
            with self.subTest(frame=frame):
                self.assertEqual(cc.grade_rep("W6", rep(v.slice(10, 10.5)), {})[0], BROKE)
                self.assertTrue(ws.closed)

    def test_invalid_upgrade_accept_is_not_a_successful_socket(self):
        v = preview()
        ws = Socket([], v.stop, accepted=False)
        v.nw = SimpleNamespace(_WS=lambda *args, **kwargs: ws)
        with patch.object(cc.time, "time", return_value=10.25):
            v._ws_worker(0)
        self.assertEqual(cc.grade_rep("W6", rep(v.slice(10, 10.5)), {})[0], BROKE)

    def test_http_worker_verifies_app_identity_not_just_status_200(self):
        v = preview()
        def edge(*args, **kwargs):
            v.stop.set()
            return 200, {}, b"another tenant's app"
        v.nw = SimpleNamespace(_edge=edge)
        with patch.object(cc.time, "time", return_value=10.25):
            v._http_worker(0)
        self.assertEqual(cc.grade_rep("W6", rep(v.slice(10, 10.5)), {})[0], BROKE)

    def test_each_socket_and_http_trailing_silence_has_its_own_gap(self):
        v = preview()
        v.http.append((11.6, 11.61, True, 200, 10))
        for k in range(3):
            v.ws[k].append((11.6, True, 5, None))
        measured = v.slice(10, 11.8)
        self.assertEqual(measured["ws_max_gap_ms"], 1500)
        self.assertEqual(measured["ws_max_gap_socket"], 3)
        self.assertEqual(measured["ws_max_gap_at"], 10.3)
        self.assertEqual(cc.grade_rep("W6", rep(measured), {})[0], BROKE)
        v = preview()
        v.ws[0].append((10.25, False, None, "closed by the server (1012)"))
        v.closes.append((10.25, 1012, 0))
        measured = rep(v.slice(10, 10.5))
        self.assertEqual(measured["cont"]["wrong"], [])
        base = cc.baseline([measured] * 3, row="W6")
        self.assertEqual(cc.grade_rep("W6", measured, base)[0], OK)

    def test_worst_websocket_gap_attribution_ignores_other_sockets_and_outside_window(self):
        v = preview()
        v.ws = {k: [(9.9, True, 5, None), (10.2, True, 5, None),
                    (10.8, True, 5, None), (11.5, True, 5, None),
                    (12.5, True, 5, None)] for k in range(4)}
        v.ws[0] = [(9.9, True, 5, None), (10.2, True, 5, None),
                   (10.5, False, None, "transport drop"),
                   (11.5, True, 5, None), (12.5, True, 5, None)]
        measured = v.slice(10, 12)
        self.assertEqual(measured["ws_max_gap_ms"], 1300)
        self.assertEqual(measured["ws_max_gap_socket"], 0)
        self.assertEqual(measured["ws_max_gap_at"], 10.2)
        self.assertNotEqual(measured["ws_max_gap_at"], measured["max_gap_at"])
        self.assertEqual(measured["ws_samples"][0], 2)
        self.assertEqual(cc.grade_rep("W6", rep(measured), {})[0], BROKE)


class MatrixEvidence(unittest.TestCase):
    def matrix(self, outcomes, agg=None, requested=3, save_error=None):
        with patch.object(cc, "continuity_ctx", side_effect=lambda c: c), patch.object(cc, "_intensity", return_value="small"), \
             patch.object(cc, "run_episodic", side_effect=outcomes), patch.object(cc.lk, "aggressor", return_value=agg), \
             patch.object(cc.lk, "save_rows", side_effect=save_error):
            return cc.run_matrix(context(), ["W12"], ["C1"], requested, cont_s=0.01, warmup_s=0, out_path="unused")

    def test_unhealthy_baseline_does_not_hide_failure_or_prove_correct_load_result(self):
        class Aggressor:
            skipped = None
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def summary(self): return {"rounds": 1, "skipped": self.skipped}
        good = rep(steps={"wake_on_edge_request": 600})
        bad = rep(status="fail", detail="wake returned wrong body", steps={"wake_on_edge_request": 600})
        measured = self.matrix([bad, good, good, good, good, good], Aggressor())
        self.assertEqual(measured["cells"]["W12|C0"]["grade"], BROKE)
        self.assertEqual(measured["cells"]["W12|C1"]["grade"], UNKNOWN)
        self.assertEqual(measured["baseline"]["W12"], {})
        with self.assertRaisesRegex(core.Fail, "interrupted"):
            cc._require_proven(measured)

    def test_round_skip_does_not_overwrite_an_observed_failure(self):
        class Aggressor:
            skipped = None
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def summary(self): return {"rounds": 1, "skipped": self.skipped}
        agg = Aggressor()
        calls = 0
        def outcome(*args):
            nonlocal calls
            calls += 1
            if calls == 4:
                agg.skipped = "round: generator saturated"
                return rep(status="fail", detail="state lost", failure_category=core.StateLoss.category)
            return rep(steps={"wake_on_edge_request": 600})
        measured = self.matrix(outcome, agg)
        self.assertEqual(measured["cells"]["W12|C1"]["grade"], BROKE)
        self.assertTrue(measured["severity1"])
        self.assertTrue(any("generator saturated" in why for why in measured["cells"]["W12|C1"]["reasons"]))

    def test_requested_but_unmeasured_aggressor_never_proves_a_pass(self):
        class Aggressor:
            skipped = None
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def summary(self): return {"rounds": 0}
        good = rep(steps={"wake_on_edge_request": 600})
        measured = self.matrix([good] * 6, Aggressor())
        self.assertEqual(measured["cells"]["W12|C1"]["grade"], UNKNOWN)
        with self.assertRaisesRegex(core.Fail, "UNPROVEN"):
            cc._require_proven(measured)

    def test_unsaved_evidence_is_unproven_but_does_not_hide_a_failure(self):
        class Aggressor:
            skipped = None
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def summary(self): return {"rounds": 1}
        good = rep(steps={"wake_on_edge_request": 600})
        for first in (good, rep(status="fail", detail="wake returned wrong body")):
            with self.subTest(first=first):
                measured = self.matrix([first, good, good, good, good, good], Aggressor(),
                                       save_error=OSError("disk full"))
                self.assertIn("disk full", measured["evidence_error"])
                self.assertEqual(measured["cells"]["W12|C1"]["grade"], UNKNOWN)
                self.assertEqual(measured["cells"]["W12|C0"]["grade"],
                                 BROKE if first["status"] == "fail" else UNKNOWN)


class Reporting(unittest.TestCase):
    @staticmethod
    def matrix(grade):
        return {"rows": ["W7"], "cols": ["C0"], "intensity": "small", "reps": 3,
                "cells": {"W7|C0": {"grade": grade, "reasons": ["no samples"]}}}

    def test_unproven_reason_is_rendered_and_losing_proof_is_a_regression(self):
        current = self.matrix(UNKNOWN)
        self.assertIn("no samples", "\n".join(report.matrix_text(current)))
        self.assertIn("unproven", "\n".join(report.matrix_text(current)))
        def result(matrix):
            return {"rows": {"continuity.matrix": {"check": "continuity.matrix", "metrics": {"continuity": matrix}}}}
        diff = report.continuity_diff([("before", result(self.matrix(OK))), ("after", result(current))], "after")
        self.assertEqual([(r["prev"], r["now"]) for r in diff["worse"]], [(OK, UNKNOWN)])


class ReleaseGate(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        here = Path(__file__).resolve().parents[2] / "research_notes" / "autoeng-loop"
        sys.path.insert(0, str(here))
        cls.rate = importlib.import_module("rate")

    def row(self, a, b):
        with patch.object(self.rate, "CONT_ROWS", "W7"), patch.object(self.rate, "CONT_COLS", "C1"):
            return self.rate.continuity_row(0, a, b)

    def test_unknown_missing_and_unavailable_gate_are_invalid_not_verified(self):
        complete = {"W7|C0": OK, "W7|C1": OK}
        for candidate in ({}, {"W7|C0": OK}, {"W7|C0": OK, "W7|C1": UNKNOWN}, {"_error": "no matrix"}):
            with self.subTest(candidate=candidate):
                row = self.row(complete, candidate)
                self.assertTrue(row["invalid"])
                self.assertLess(row["verified"], row["n"])
        with patch.object(self.rate.os.path, "exists", return_value=False):
            self.assertIn("_error", self.rate.giga_continuity("offline"))

    def test_candidate_failure_retains_precedence_over_missing_baseline(self):
        row = self.row({}, {"W7|C0": OK, "W7|C1": BROKE})
        self.assertIsNone(row["invalid"])
        self.assertEqual(row["continuity_broken"][0]["cell"], "W7×C1")
        self.assertTrue(row["continuity_unproven"])


if __name__ == "__main__":
    unittest.main()
