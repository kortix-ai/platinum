package main

import (
	"encoding/json"
	"strings"
	"testing"
)

// The control plane asks for the punch with the template.snapshot payload's
// zeroHoles; a payload without it (every capture today, an older control plane)
// keeps the image as CH wrote it.
func TestTemplateSnapshotPayloadCarriesZeroHoles(t *testing.T) {
	var on, off templateSnapshotReq
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_a","templateName":"stateful-tpl_a","compact":true,"zeroHoles":true}`), &on); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_b","templateName":"stateful-tpl_b","compact":true}`), &off); err != nil {
		t.Fatal(err)
	}
	if !on.ZeroHoles || !on.Compact || off.ZeroHoles {
		t.Fatalf("decoded %+v and %+v", on, off)
	}
}

// The punch runs only for a capture asked for it, after CH has written the
// image and before meta.json makes it visible to restores (and so before any
// restore can read it or record a wake-up list named by it) and before the
// page-cache warm reads it.
func TestSnapshotTemplatePunchesZeroHolesBeforeTheImageIsVisible(t *testing.T) {
	body := stripComments(funcBody(t, srcOf(t, "snapshot.go"), "func snapshotTemplate("))
	punch := strings.Index(body, "punchTemplateZeroHoles(templateName, snapDir)")
	snap := strings.Index(body, `"snapshot", "file://"+snapDir`)
	meta := strings.Index(body, `"meta.json"`)
	warm := strings.Index(body, "warmOneSnapshot(snapDir)")
	if punch < 0 || snap < 0 || meta < 0 || warm < 0 {
		t.Fatalf("snapshotTemplate: punch %d, CH snapshot %d, meta.json %d, warm %d", punch, snap, meta, warm)
	}
	if !(snap < punch && punch < meta && punch < warm) {
		t.Fatal("the zero-hole punch must come after CH writes the image and before meta.json and the warm")
	}
	if !strings.HasSuffix(strings.TrimSpace(body[:punch]), "if zeroHoles {") {
		t.Fatal("the zero-hole punch must run only for a capture asked for it (zeroHoles)")
	}
}
