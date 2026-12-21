import unittest

from checks_gpu_uid import NEEDS_OWN_UID, offer_problems


def host(offered, *gpus):
    return {"id": "h1", "gpu_total": offered, "metadata": {"gpus": [{"bdf": b, "state": s, **({"why": w} if w else {})} for b, s, w in gpus]}}


class GpuOffer(unittest.TestCase):
    def test_an_offer_that_matches_the_report(self):
        self.assertEqual(offer_problems([host(1, ("a", "free", ""), ("b", "quarantined", "reset: I/O error"))], set()), [])
        self.assertEqual(offer_problems([{"id": "cpu", "gpu_total": 0, "metadata": {}}], set()), [])

    def test_a_quarantined_gpu_on_offer_or_without_a_reason(self):
        self.assertIn("offers 1 GPUs and has 0 usable", offer_problems([host(1, ("a", "quarantined", "x"))], set())[0])
        self.assertIn("does not say why ['a']", offer_problems([host(0, ("a", "quarantined", ""))], set())[0])

    def test_a_host_without_a_uid_per_vm(self):
        self.assertEqual(offer_problems([host(0, ("a", "quarantined", NEEDS_OWN_UID))], {"h1"}), [])
        self.assertEqual(len(offer_problems([host(1, ("a", "resetting", ""))], {"h1"})), 2)
        self.assertEqual(len(offer_problems([host(0, ("a", "quarantined", "reset: I/O error"))], {"h1"})), 1)


if __name__ == "__main__":
    unittest.main()
