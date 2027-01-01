"""Offline redaction oracle, not live-platform evidence."""
import unittest
from core import Fail
from checks_create_secret_policy import assert_secret_view


class SecretCreateViewTests(unittest.TestCase):
    def test_exact_binding_set(self):
        assert_secret_view({"secrets": [{"secret_id": "a"}, {"secret_id": "b"}]}, ["a", "b"], ["value-a"])

    def test_missing_duplicate_or_extra_binding_is_refused(self):
        for ids in [["a"], ["a", "a"], ["a", "b", "c"]]:
            with self.subTest(ids=ids), self.assertRaises(Fail):
                assert_secret_view({"secrets": [{"secret_id": i} for i in ids]}, ["a", "b"], [])

    def test_no_value_or_placeholder_in_error(self):
        for leaked in ["secret-value", "pt_secret_fake"]:
            with self.subTest(leaked=leaked), self.assertRaises(Fail) as error:
                assert_secret_view({"secrets": [{"secret_id": "a"}], "leak": leaked}, ["a"], ["secret-value"])
            self.assertNotIn(leaked, str(error.exception))


if __name__ == "__main__":
    unittest.main()
