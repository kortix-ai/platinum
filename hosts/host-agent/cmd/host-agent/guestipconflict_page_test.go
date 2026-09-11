package main

// The guest-address refusal must not page. The CP has said so since #649.
//
// PROD 2026-09-02, 06:58:56 UTC:
//
//	host-command sandbox.start failed: resume sbx_01M164AYM2VQ9H67DFQNZQGHVB:
//	guest IP 10.42.2.26 is already reserved on this host (live hypervisor or
//	in-flight allocation) — refusing to double-allocate
//
// The control plane's own host_events for that exact failure, same second:
//
//	cmd_failed_benign    | warn | sandbox.start: resume sbx_…: guest IP …
//	start_replace_needed | warn | resume sbx_…: guest IP …
//
// Two warns and a production Error page for one failure. api/hosts.ts routes it
// through isGuestIpConflict, files both rows at warn, leaves the box 'stopped'
// so the next start re-places it with its memory image intact, and its comment
// states the case: "A page here is a false positive by construction — nobody
// woken by it can do anything a retry does not." The page is raised HERE, and
// the host had no mirror of that judgement, so the noisy side won.
//
// Third instance of the same shape, after isTenantBuildInputFault (2026-08-11)
// and isSubjectGoneFailure (2026-08-22): a classification that lives only on the
// control plane while the page is raised on the host.
//
// THE REFUSAL ITSELF IS NOT TOUCHED. A duplicate guest IP is the 2026-08-05
// outage — the two VMs ARP-fight, DNS resolves over short UDP to the gateway,
// TCP dies, and the user reads it as "no internet" with nothing marked failed.
// reclaimGuestIP must keep refusing; only the page goes away.

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// The three wordings reclaimGuestIP can produce (pause.go). All must be covered:
// the distinction between them is about what the HOST could name, not about what
// anyone should do — either way this host cannot serve this box and another can.
func allThreeRefusals() []string {
	return []string{
		fmt.Sprintf("resume %s: guest IP %s was reserved for this sandbox but %s is running on it now — refusing to double-allocate",
			"sbx_01M164AYM2VQ9H67DFQNZQGHVB", "10.42.2.26", "sbx_01OTHER"),
		fmt.Sprintf("resume %s: guest IP %s is now held by sandbox %s on this host — refusing to double-allocate",
			"sbx_01M164AYM2VQ9H67DFQNZQGHVB", "10.42.2.26", "sbx_01OTHER"),
		fmt.Sprintf("resume %s: guest IP %s is already reserved on this host (live hypervisor or in-flight allocation) — refusing to double-allocate",
			"sbx_01M164AYM2VQ9H67DFQNZQGHVB", "10.42.2.26"),
	}
}

func TestTheResumeRefusalThatPagedOn20260902(t *testing.T) {
	// Verbatim from the prod host_command row.
	const observed = "resume sbx_01M164AYM2VQ9H67DFQNZQGHVB: guest IP 10.42.2.26 is already reserved on this host (live hypervisor or in-flight allocation) — refusing to double-allocate"
	if !isGuestIPConflictRefusal(observed) {
		t.Fatal("the guest-address refusal still pages on-call while the CP files it warn — this is the 2026-09-02 noise")
	}
}

func TestEveryRefusalWordingIsCovered(t *testing.T) {
	// reclaimGuestIP picks a wording by how much it can say about the holder.
	// Missing one would leave a page that fires only for some conflicts, which
	// is worse than either extreme: nobody could tell what the alert means.
	for _, msg := range allThreeRefusals() {
		if !isGuestIPConflictRefusal(msg) {
			t.Fatalf("refusal wording not recognised: %q", msg)
		}
	}
}

func TestTheAnchorMatchesTheControlPlanesOwn(t *testing.T) {
	// isGuestIpConflict in apps/api/src/buildRetry.ts is
	// /refusing to double-allocate/. Two components that disagree about the same
	// failure is the bug this fixes, so pin that they test the same substring:
	// a message the CP would classify and the host would not is a regression.
	for _, msg := range allThreeRefusals() {
		if !strings.Contains(msg, "refusing to double-allocate") {
			t.Fatalf("wording drifted away from the CP's anchor: %q", msg)
		}
	}
	// ...and the host must not be BROADER than the CP either: suppressing
	// something the CP still files at error would hide a real failure.
	if isGuestIPConflictRefusal("guest IP 10.42.2.26 is already reserved on this host") {
		t.Fatal("suppressed a message the CP's own predicate would NOT match")
	}
}

func TestRealFailuresStillPage(t *testing.T) {
	// The call site exists because real infra failures once festered invisibly
	// (the 2026-07-21 archive storm). Every narrowing has to prove it did not
	// blind us — including the failure this same race produced on its other
	// coin-toss outcome, which IS a genuine defect worth paging until the
	// control-plane fix lands.
	for _, c := range []struct{ name, errMsg string }{
		{"lost stop snapshot", "read stop-meta: open /var/platinum/data/vms/sbx_01KZD21DP1MC5N9BP4S5V789PC/stop-snap/stop-meta.json: no such file or directory"},
		{"disk full", "write rootfs: no space left on device"},
		{"s3 deadline", "s3 upload: context deadline exceeded"},
		{"CH died", "cloud-hypervisor exited with status 1"},
		{"allocator exhausted", "no free guest IP left in 10.42.0.0/16"},
	} {
		if isGuestIPConflictRefusal(c.errMsg) {
			t.Fatalf("%s was suppressed — that is a real failure and must page", c.name)
		}
	}
}

func TestSuppressionIsOpAgnostic(t *testing.T) {
	// Unlike the build and backup mirrors, this one is deliberately NOT scoped
	// to an op. reclaimGuestIP is reached from resume and from restore, and the
	// refusal means the same thing either way — this host cannot serve this box.
	// The message is specific enough to carry the scoping on its own; the CP's
	// isGuestIpConflict takes no op for the same reason.
	if !isGuestIPConflictRefusal(allThreeRefusals()[2]) {
		t.Fatal("the refusal must be recognised regardless of which op produced it")
	}
}

func TestSourceGuardTheGuestIPSuppressionIsWired(t *testing.T) {
	// The predicate tests above would all pass with the call site untouched.
	// Assert the wiring, comments stripped — same guard as the build fault's.
	raw, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	var code strings.Builder
	for _, line := range strings.Split(string(raw), "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	if !strings.Contains(code.String(), "!isGuestIPConflictRefusal(errMsg)") {
		t.Fatal("the guest-address refusal is no longer gated — it pages on-call again while the CP files it warn")
	}
}
