"""sandbox.warm_pool_batch_claim's reading of /metrics (checks_sandbox_pool_batch.pool_claim_counters)."""
from checks_sandbox_pool_batch import pool_claim_counters

TEXT = """# HELP platinum_create_gate_batches_total Batches the create gates sent (flags.create_gate_batch), by gate.
# TYPE platinum_create_gate_batches_total counter
platinum_create_gate_batches_total{gate="admit"} 40
platinum_create_gate_batches_total{gate="reserve"} 12
platinum_create_gate_batches_total{gate="pool_claim"} 7
platinum_create_gate_batched_total{gate="admit"} 100
platinum_create_gate_batched_total{gate="reserve"} 30
platinum_create_gate_batched_total{gate="pool_claim"} 19
"""


def test_reads_the_pool_claim_counters():
    assert pool_claim_counters(TEXT) == (7, 19)


def test_an_older_build_without_them_is_none():
    assert pool_claim_counters(TEXT.replace('gate="pool_claim"', 'gate="other"')) is None
    assert pool_claim_counters("") is None


def test_the_admit_counters_are_never_read_as_pool_claims():
    only_admit = "\n".join(l for l in TEXT.splitlines() if "pool_claim" not in l)
    assert pool_claim_counters(only_admit) is None
