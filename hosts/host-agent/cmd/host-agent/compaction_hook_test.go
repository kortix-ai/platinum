package main

import (
	"os"
	"strings"
	"testing"
)

// The compaction tests exercise the feature itself; production enables it per host.
func init() { _ = os.Setenv("PT_TEMPLATE_COMPACTION", "1") }

func TestSandboxCreateSchedulesExistingTemplateCompactionAfterClone(t *testing.T) {
	body := caseBody(t, srcOf(t, "main.go"), "sandbox.create")
	clone := strings.Index(body, "ip, err = startVM(")
	schedule := strings.Index(body, "casMat.ScheduleTemplateCompaction(p.TemplateID, p.RootfsPath)")
	ready := strings.Index(body, "waitForGuestReady(")
	if clone < 0 || schedule < 0 || ready < 0 {
		t.Fatalf("sandbox.create wiring missing: startVM=%d schedule=%d waitForGuestReady=%d", clone, schedule, ready)
	}
	if schedule < clone {
		t.Fatal("template compaction is scheduled before the first create clones the rootfs")
	}
	if schedule > ready {
		t.Fatal("template compaction waits for guest readiness instead of enqueueing immediately after the clone")
	}
}
