"""Local tests for the verifier half of checks_browsers_signing_keys; they do not replace the live check."""
import unittest

import checks_browsers_signing_keys as c


class Ed25519(unittest.TestCase):
    # RFC 8032 section 7.1, tests 1 and 2.
    VECTORS = [
        ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
         "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
         "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
        ("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
         "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
         "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    ]

    def test_public_key_and_verify_match_rfc_8032(self):
        for seed, pub, msg, sig in self.VECTORS:
            self.assertEqual(c.ed25519_public(bytes.fromhex(seed)).hex(), pub)
            self.assertTrue(c.ed25519_verify(bytes.fromhex(pub), bytes.fromhex(msg), bytes.fromhex(sig)))
            bad = bytearray(bytes.fromhex(sig))
            bad[0] ^= 1
            self.assertFalse(c.ed25519_verify(bytes.fromhex(pub), bytes.fromhex(msg), bytes(bad)))
            self.assertFalse(c.ed25519_verify(bytes.fromhex(pub), b"other", bytes.fromhex(sig)))

    def test_thumbprint_matches_rfc_8037(self):
        self.assertEqual(c.thumbprint("11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo"), "kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k")


if __name__ == "__main__":
    unittest.main()
