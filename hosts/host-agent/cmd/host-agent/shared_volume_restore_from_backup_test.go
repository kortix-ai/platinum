package main

import (
	"strings"
	"testing"
)

func TestRestoreFromBackupCarriesAndDrainsSupersededSharedAttachments(t *testing.T) {
	src := srcOf(t, "main.go")
	start := strings.Index(src, `case "sandbox.restore_from_backup":`)
	end := strings.Index(src[start:], `case "sandbox.transfer":`)
	if start < 0 || end < 0 {
		t.Fatal("restore_from_backup command case not found")
	}
	body := src[start : start+end]
	for _, want := range []string{
		`SupersededAttachmentIDs []string ` + "`json:\"supersededAttachmentIds,omitempty\"`",
		"cleanupSupersededSharedVolumeAttachments(p.SandboxID, p.SupersededAttachmentIDs)",
		"restore_from_backup: retire superseded shared-volume attachments",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("restore_from_backup lost Shared Volume recovery guard %q", want)
		}
	}
	drain := strings.Index(body, "cleanupSupersededSharedVolumeAttachments")
	boot := strings.Index(body, "startVM(p.SandboxID")
	if drain < 0 || boot < 0 || drain > boot {
		t.Fatal("restore_from_backup can cold-boot before draining superseded Shared attachment metadata")
	}
}
