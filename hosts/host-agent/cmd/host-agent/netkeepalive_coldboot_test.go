package main

import (
	"os"
	"strings"
	"testing"
)

// A cold boot gets the virtio-net RX-stall keepalive the moment its guest
// answers, as a restore does, not from the next 30 s ensureNetKeepalives sweep:
// Kortix sees its first S3 download after a cold boot stall for 12 s on 3-11%
// of boots, before the sweep reaches the guest.
func TestColdBootsStartTheNetKeepaliveAtGuestReady(t *testing.T) {
	src := func(name string) string {
		raw, err := os.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	main := src("main.go")
	create := main[strings.Index(main, `case "sandbox.create":`):]
	create = create[:strings.Index(create, `case "sandbox.`+"restore"+`":`)]
	ready := strings.Index(create, "markBootReady(p.SandboxID)")
	ka := strings.Index(create, "go startGuestNetKeepalive(p.SandboxID)")
	running := strings.Index(create, `"state": "running"`)
	if ready < 0 || ka < ready || running < ka {
		t.Fatalf("sandbox.create must start the keepalive after the guest is ready and before it reports running (ready=%d keepalive=%d running=%d)", ready, ka, running)
	}
	backup := main[strings.Index(main, `case "sandbox.restore_from_backup":`):]
	backup = backup[:strings.Index(backup, `case "sandbox.transfer":`)]
	if !strings.Contains(backup, "go startGuestNetKeepalive(p.SandboxID)") {
		t.Fatal("sandbox.restore_from_backup cold-boots a staged rootfs and must start the keepalive")
	}
	if !strings.Contains(main, "go startGuestNetKeepalive(id)\n") {
		t.Fatal("a resize that boots fresh at the new topology must start the keepalive once its guest answers")
	}
	pause := src("pause.go")
	diskOnly := pause[strings.Index(pause, `timing.begin("guest_ready")`):]
	diskOnly = diskOnly[:strings.Index(diskOnly, "volAfterBoot(")]
	if !strings.Contains(diskOnly, "go startGuestNetKeepalive(sandboxID)") {
		t.Fatal("the disk-only resume cold-boots and must start the keepalive once its guest answers")
	}
}
