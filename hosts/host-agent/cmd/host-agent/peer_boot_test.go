package main

// The GUEST half of cross-VM peering.
//
// peer_wire_test.go covers the CP-to-agent contract and l2iso_test.go covers
// what the agent does with it. Neither can see the last step: what the guest
// actually advertises. celld has no peer list (its --help offers only
// --advertise), so nodes find each other through the bucket and the ONE thing
// the guest must get right is advertising an address a peer in another microVM
// can reach. A node that advertises loopback is invisible to every peer, and
// nothing reports it — the ensemble simply never forms and each node believes
// it is alone.
//
// That decision lives in infra/celld/celld-boot.sh, a shell script inside a
// template image, which no other test in this repo would ever execute. It runs
// here because this is where the rest of the peering mechanism is tested, and
// because this package's CI job is the one that would catch a regression in it.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestCelldBootScriptDecisions(t *testing.T) {
	script := filepath.Join("..", "..", "..", "..", "infra", "celld", "test", "boot_test.sh")
	if _, err := os.Stat(script); err != nil {
		t.Skipf("boot test not present at %s: %v", script, err)
	}
	for _, bin := range []string{"bash", "python3"} {
		if _, err := exec.LookPath(bin); err != nil {
			t.Skipf("%s is required to exercise the boot script", bin)
		}
	}
	out, err := exec.Command("bash", script).CombinedOutput()
	t.Logf("%s", out)
	if err != nil {
		t.Fatalf("celld-boot.sh decisions regressed: %v", err)
	}
	// The harness prints one line per case; a script that silently did nothing
	// would exit 0 with no output, which must not read as success.
	if n := strings.Count(string(out), "  ok   "); n < 10 {
		t.Fatalf("expected the full case list, got %d passing lines:\n%s", n, out)
	}
}
