"""guest.srso_follows_cmdline's parser and verdict on what real guests print (EU EPYC 8534P on Safe RET,
a Zen 5 guest, and the nested 6.8.0-88 guest booted with spec_rstack_overflow=microcode)."""
import unittest

import checks_guest_srso as s

EU = "state=Mitigation: Safe RET\ncpu=AuthenticAMD/25/AMD EPYC 8534P 64-Core Processor\npair_ns=885\n"
ZEN5 = "state=Not affected\ncpu=AuthenticAMD/26/AMD Ryzen 9 9950X3D 16-Core Processor\npair_ns=132\n"
FLAGGED = ("token=spec_rstack_overflow=microcode\nstate=Vulnerable: Microcode, no safe RET\n"
           "cpu=AuthenticAMD/25/AMD EPYC 8434P 48-Core Processor\npair_ns=298\n")


class SRSOFollowsCmdline(unittest.TestCase):
    def test_parse(self):
        d = s.parse(EU)
        self.assertEqual(d, {"token": "", "state": "Mitigation: Safe RET",
                             "cpu": "AuthenticAMD/25/AMD EPYC 8534P 64-Core Processor", "pair_ns": 885})
        self.assertEqual(s.parse(FLAGGED)["token"], "microcode")
        self.assertIsNone(s.parse("state=x\npair_ns=\n")["pair_ns"])

    def test_unflagged_guests_pass(self):
        self.assertIsNone(s.verdict(s.parse(EU)))
        self.assertIsNone(s.verdict(s.parse(ZEN5)))

    def test_flagged_guest_passes(self):
        self.assertIsNone(s.verdict(s.parse(FLAGGED)))
        self.assertIsNone(s.verdict(s.parse(FLAGGED.replace("Vulnerable: Microcode, no safe RET", "Not affected"))))

    def test_a_token_that_did_not_take_fails(self):
        self.assertIn("asks for", s.verdict(s.parse("token=spec_rstack_overflow=microcode\n" + EU)))

    def test_a_token_without_microcode_fails(self):
        # Linux 6.8: microcode requested on a CPU without the IBPB-extending microcode = no SRSO defence.
        for state in ("Vulnerable: No microcode", "Vulnerable", "Vulnerable: Safe RET, no microcode"):
            out = FLAGGED.replace("Vulnerable: Microcode, no safe RET", state)
            self.assertIn("asks for", s.verdict(s.parse(out)), state)

    def test_a_token_on_a_cpu_with_another_mitigation_passes(self):
        out = FLAGGED.replace("Vulnerable: Microcode, no safe RET", "Mitigation: IBPB")
        self.assertIsNone(s.verdict(s.parse(out)))

    def test_microcode_mode_without_a_token_fails(self):
        self.assertIn("did not ask", s.verdict(s.parse(FLAGGED.split("\n", 1)[1])))

    def test_host_refusal_is_told_apart(self):
        self.assertTrue(s.host_refuses(s.parse("state=Vulnerable: Safe RET, no microcode\n")))
        self.assertTrue(s.host_refuses(s.parse("state=Vulnerable\n")))
        self.assertFalse(s.host_refuses(s.parse(EU)))
        self.assertFalse(s.host_refuses(s.parse(ZEN5)))

    def test_no_state_fails(self):
        self.assertIn("no spec_rstack_overflow", s.verdict(s.parse("pair_ns=1\n")))

    def test_the_guest_script_prints_what_the_parser_reads(self):
        # Run under sh here (this machine's own /proc and /sys): every line it prints parses.
        import subprocess
        out = subprocess.run(["sh", "-c", s.GUEST_SRSO.replace("count=200000", "count=1000")],
                             capture_output=True, text=True, check=True).stdout
        d = s.parse(out)
        self.assertTrue(d["cpu"])
        self.assertIsInstance(d["pair_ns"], int)


if __name__ == "__main__":
    unittest.main()
