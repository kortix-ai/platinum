"""sandbox.delete_beside_restores_frees's host reading (checks_teardown_yield.parse_host, judge_host)."""
import pytest

from checks_teardown_yield import HOST_OK, judge_host, parse_host
from core import Fail

A, B, C = "sbx_01AAAAAAAAAAAAAAAAAAAAAAAA", "sbx_01BBBBBBBBBBBBBBBBBBBBBBBB", "sbx_01CCCCCCCCCCCCCCCCCCCCCCCC"


def line_total(sid, mode, kill=180, net=2):
    return f"2026/12/26 15:36:09 [perf] {sid} teardown total=200ms kill={kill}ms net={net}ms({mode}) files=1ms yield=bringups=3"


def line_deferred(sid, waited):
    return (f"2026/12/26 15:36:11 [perf] {sid} teardown-deferred waited={waited}ms net=41ms why=quiet bringups=0 "
            "(released ip=10.42.4.2 tap=pt-clo-1026)")


def test_reads_flag_bound_and_both_lines():
    out = "\n".join([HOST_OK, "YIELD_ON", "MAXMS=3000", line_total(A, "deferred"), line_deferred(A, 1450),
                     line_total(B, "inline")])
    st = parse_host(out)
    assert st["yield"] is True and st["max_ms"] == 3000
    assert st["teardowns"][A] == {"total": 200, "kill": 180, "net": 2, "mode": "deferred", "waited": 1450,
                                  "deferred_net": 41, "why": "quiet"}
    assert st["teardowns"][B]["mode"] == "inline" and "waited" not in st["teardowns"][B]


def test_default_bound_and_off():
    st = parse_host(f"{HOST_OK}\nMAXMS=\n")
    assert st == {"yield": False, "max_ms": 5000, "teardowns": {}}


def test_bound_is_clamped_like_the_agent():
    assert parse_host(f"{HOST_OK}\nMAXMS=10\n")["max_ms"] == 250
    assert parse_host(f"{HOST_OK}\nMAXMS=999999\n")["max_ms"] == 60000
    assert parse_host(f"{HOST_OK}\nMAXMS=0\n")["max_ms"] == 5000  # <= 0 is the default, as in the agent


def test_unread_host_is_none():
    assert parse_host("sudo: a password is required\n") is None


def test_judge_counts_and_maxima():
    st = parse_host("\n".join([HOST_OK, "YIELD_ON", line_total(A, "deferred", kill=210), line_deferred(A, 900),
                               line_total(B, "inline", kill=150), line_total(C, "deferred"), line_deferred(C, 4000)]))
    assert judge_host(st, {A, B, C}) == {"teardowns_read": 3, "teardowns_deferred": 2,
                                         "deferred_waited_max_ms": 4000, "delete_kill_max_ms": 210}


def test_judge_ignores_other_sandboxes():
    st = parse_host("\n".join([HOST_OK, line_total(C, "deferred")]))
    assert judge_host(st, {A}) == {"teardowns_read": 0, "teardowns_deferred": 0}


def test_a_held_teardown_that_never_finished_fails():
    st = parse_host("\n".join([HOST_OK, "YIELD_ON", line_total(A, "deferred")]))
    with pytest.raises(Fail, match="never finished"):
        judge_host(st, {A})


def test_a_held_teardown_past_its_bound_fails():
    st = parse_host("\n".join([HOST_OK, "YIELD_ON", "MAXMS=2000", line_total(A, "deferred"), line_deferred(A, 3200)]))
    with pytest.raises(Fail, match="past its 2000 ms bound"):
        judge_host(st, {A})
