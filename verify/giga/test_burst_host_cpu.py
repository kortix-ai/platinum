"""network.burst_teardown_overlap's host reading (checks_burst_host_cpu.host_state)."""
from checks_burst_host_cpu import HOST_OK, host_state


def test_reads_both_knobs():
    assert host_state(f"{HOST_OK}\nIDLE_ON\nRETRANS=20\n") == {"idle": True, "retrans": 20}


def test_defaults_when_off():
    assert host_state(f"{HOST_OK}\nRETRANS=100\n") == {"idle": False, "retrans": 100}


def test_unread_host_is_none():
    assert host_state("sudo: a password is required\n") is None


def test_no_bridge_value_is_none_not_a_crash():
    assert host_state(f"{HOST_OK}\nRETRANS=\n") == {"idle": False, "retrans": None}
