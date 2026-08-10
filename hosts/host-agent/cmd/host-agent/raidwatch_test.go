package main

// Disk-failure alerting, because mdmonitor has provided none since 2026-07-07.
//
//   mdadm: No mail address or alert command - not monitoring.
//
// It wants a MAILADDR or PROGRAM in mdadm.conf, has neither, and exits 1 at
// boot — FAILED on every prod host. A dying drive would have surfaced as
// sandboxes failing rather than as a disk alert.
//
// The parsing is the part that must be right: a monitor that silently reads
// nothing looks exactly like a healthy fleet.

import (
	"strings"
	"testing"
)

// Real /proc/mdstat from pt-host-ams-1, healthy.
const healthyMdstat = `Personalities : [raid0] [raid1]
md2 : active raid0 nvme1n1p4[1] nvme0n1p5[0]
      7501212672 blocks super 1.2 512k chunks

md0 : active raid1 nvme1n1p2[1] nvme0n1p3[0]
      523264 blocks super 1.2 [2/2] [UU]

md1 : active raid1 nvme1n1p3[1] nvme0n1p4[0]
      104791040 blocks super 1.2 [2/2] [UU]

unused devices: <none>`

func TestHealthyFleetReportsNothing(t *testing.T) {
	// Verbatim from prod. A false positive here pages on every host every five
	// minutes, which is how a channel gets muted.
	for name, degraded := range parseMdstat(healthyMdstat) {
		if degraded {
			t.Fatalf("healthy array %s reported DEGRADED", name)
		}
	}
}

func TestFailedMemberIsDetected(t *testing.T) {
	// THE CASE THIS EXISTS FOR: one member dropped out of the RAID1 root.
	got := parseMdstat(strings.Replace(healthyMdstat,
		"104791040 blocks super 1.2 [2/2] [UU]",
		"104791040 blocks super 1.2 [2/1] [U_]", 1))
	if !got["md1"] {
		t.Fatal("a failed member on md1 was not detected — this is the whole point")
	}
	if got["md0"] {
		t.Fatal("md0 was wrongly implicated by md1's failure")
	}
}

func TestBothMembersFailedIsDetected(t *testing.T) {
	got := parseMdstat(strings.Replace(healthyMdstat,
		"523264 blocks super 1.2 [2/2] [UU]",
		"523264 blocks super 1.2 [0/2] [__]", 1))
	if !got["md0"] {
		t.Fatal("a fully failed array was not detected")
	}
}

func TestRaid0IsNotReportedDegraded(t *testing.T) {
	// md2 is RAID0 and prints no [Ux] block: it has no degraded STATE. Treating
	// its absence as failure would page constantly on every host.
	got := parseMdstat(healthyMdstat)
	if v, present := got["md2"]; present && v {
		t.Fatal("RAID0 array reported degraded — it has no redundancy to lose")
	}
}

func TestEveryArrayIsSeen(t *testing.T) {
	// A parser that silently matches nothing is indistinguishable from a
	// healthy fleet — the exact failure mode mdmonitor had.
	got := parseMdstat(healthyMdstat)
	for _, want := range []string{"md0", "md1"} {
		if _, ok := got[want]; !ok {
			t.Fatalf("array %s was not parsed at all", want)
		}
	}
}

func TestGarbageAndEmptyInputAreSafe(t *testing.T) {
	// /proc/mdstat is absent on a host with no md arrays; that must not panic
	// or invent a degradation.
	for _, in := range []string{"", "Personalities : [raid1]\n", "not mdstat at all"} {
		for name, degraded := range parseMdstat(in) {
			if degraded {
				t.Fatalf("input %q invented a degraded array %s", in, name)
			}
		}
	}
}

func TestRecoveringArrayIsStillDegraded(t *testing.T) {
	// Mid-rebuild the array is [U_] with a recovery line. It is not healthy yet
	// and must keep reporting until both members are back.
	got := parseMdstat(strings.Replace(healthyMdstat,
		"104791040 blocks super 1.2 [2/2] [UU]",
		"104791040 blocks super 1.2 [2/1] [U_]\n      [==>..]  recovery = 12.3%", 1))
	if !got["md1"] {
		t.Fatal("an array mid-rebuild was reported healthy")
	}
}
