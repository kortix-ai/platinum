package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"log"
	"os"
	"strings"
	"testing"
)

// A stateful template's capture must hold the guest's filesystem frozen across
// pause+snapshot, as a stop does: Dev h3 2026-12-04, a capture taken with block
// I/O in flight restored every clone with a dead disk (EIO on every file read)
// while the clones read running. Its clones must thaw on restore.
func TestTemplateCaptureFreezesTheGuestAcrossTheSnapshot(t *testing.T) {
	src := readSource(t, "snapshot.go")
	capture := funcBody(t, src, "func snapshotTemplate(")
	freeze := strings.Index(capture, "freezeGuestForStopSnapshot(sandboxID)")
	pause := strings.Index(capture, `"pause"`)
	if freeze < 0 || pause < 0 || freeze > pause {
		t.Fatal("snapshotTemplate must freeze the guest's filesystem before it pauses the VM")
	}
	quiesce := capture[freeze:pause]
	// Review of #4066: a guest that refused the freeze failed the capture,
	// where main (which never froze) captured it. It degrades to main's capture.
	if strings.Contains(quiesce, "stopQuiesceRefused") || strings.Contains(quiesce, "return nil, fmt.Errorf(") {
		t.Fatal("a refused freeze must not fail the capture: it is captured unfrozen, as on main")
	}
	if !strings.Contains(capture[:pause], "fsFrozen := templateCaptureQuiesce(sandboxID, templateName,") {
		t.Fatal("snapshotTemplate must take its freeze verdict from templateCaptureQuiesce")
	}
	if !strings.Contains(capture, "FsFrozen: fsFrozen,") {
		t.Fatal("the capture's meta must record that it was taken frozen")
	}
	// restoreClone delegates to restoreCloneOpts (the per-call options of a
	// restore_clone command); the capture's meta is read and applied there.
	restore := funcBody(t, src, "func restoreCloneOpts(")
	if !strings.Contains(restore, "thawFS: meta.FsFrozen") {
		t.Fatal("a clone of a frozen capture must thaw (restoreCloneFrom's thawFS)")
	}
}

func TestTemplateCaptureQuiesceVerdicts(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	for _, tc := range []struct {
		name       string
		verdict    stopQuiesce
		err        error
		wantFrozen bool
		wantThaw   bool
	}{
		{"frozen", stopQuiesceFrozen, nil, true, false},
		{"agent without fs_freeze", stopQuiesceUnsupported, errors.New("unknown op fs_freeze"), false, false},
		{"refused", stopQuiesceRefused, errors.New("FIFREEZE /: device or resource busy"), false, true},
	} {
		logged.Reset()
		thawed := false
		frozen := templateCaptureQuiesce("sbx_builder", "stateful-tpl_x",
			func() (stopQuiesce, error) { return tc.verdict, tc.err },
			func() error { thawed = true; return nil })
		if frozen != tc.wantFrozen || thawed != tc.wantThaw {
			t.Fatalf("%s: frozen=%v thawed=%v, want frozen=%v thawed=%v", tc.name, frozen, thawed, tc.wantFrozen, tc.wantThaw)
		}
		if tc.verdict == stopQuiesceRefused && !strings.Contains(logged.String(), "capturing unfrozen") {
			t.Fatalf("a refused freeze must be logged; got %q", logged.String())
		}
	}
}

// Captures written before this field exist on every host: they read as not
// frozen, and their clones restore exactly as before.
func TestSnapshotMetaFsFrozenRoundTripsAndDefaultsOff(t *testing.T) {
	b, err := json.Marshal(snapshotMeta{Name: "stateful-tpl_x", FsFrozen: true})
	if err != nil || !strings.Contains(string(b), `"fsFrozen":true`) {
		t.Fatalf("marshal: %s %v", b, err)
	}
	var old snapshotMeta
	if err := json.Unmarshal([]byte(`{"name":"stateful-tpl_x","guestIp":"10.0.0.2","guestMac":"02:00:00:00:00:01","ramMb":0,"cpu":0,"builtAt":"2026-12-04T22:04:32Z"}`), &old); err != nil || old.FsFrozen {
		t.Fatalf("an old meta.json must read as not frozen: %+v %v", old, err)
	}
}
