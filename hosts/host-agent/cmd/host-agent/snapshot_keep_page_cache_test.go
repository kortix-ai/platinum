package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A browser template's builder starts Chromium once so its files are in the guest
// page cache. The default prep drops that cache before the snapshot, so every clone
// read Chromium again from its own disk (prepTemplateGuest). keepPageCache keeps it.

func TestTemplateSnapshotPayloadCarriesKeepPageCache(t *testing.T) {
	// The seed baker's payload for a browser template, and the one every other
	// template (and an older control plane) sends.
	var keep, old templateSnapshotReq
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_a","templateName":"stateful-tpl_a","keepPageCache":true}`), &keep); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"sandboxId":"sbx_b","templateName":"stateful-tpl_b"}`), &old); err != nil {
		t.Fatal(err)
	}
	if !keep.KeepPageCache || keep.SandboxID != "sbx_a" || keep.TemplateName != "stateful-tpl_a" {
		t.Fatalf("browser payload decoded as %+v", keep)
	}
	if old.KeepPageCache || old.SandboxID != "sbx_b" || old.TemplateName != "stateful-tpl_b" {
		t.Fatalf("payload without the field decoded as %+v; it must keep the old drop", old)
	}
}

func TestPrepTemplateGuestKeepPageCacheSyncsAndNeverDrops(t *testing.T) {
	var ran []string
	drop, sync := templatePrepDropCache, templatePrepSync
	t.Cleanup(func() { templatePrepDropCache, templatePrepSync = drop, sync })
	templatePrepDropCache = func(id string) { ran = append(ran, "drop "+id) }
	templatePrepSync = func(id string) { ran = append(ran, "sync "+id) }

	prepTemplateGuest("sbx_keep", true)
	if got := strings.Join(ran, ","); got != "sync sbx_keep" {
		t.Fatalf("keepPageCache ran %q, want only the sync (prep_snapshot drops the page cache)", got)
	}
	ran = nil
	prepTemplateGuest("sbx_default", false)
	if got := strings.Join(ran, ","); got != "drop sbx_default" {
		t.Fatalf("default ran %q, want prep_snapshot as before", got)
	}
}

func TestSnapshotTemplateTakesItsPrepFromThePayload(t *testing.T) {
	// The seam test above holds only if snapshotTemplate goes through it, and the
	// handler passes the payload's field on.
	body := stripComments(funcBody(t, srcOf(t, "snapshot.go"), "func snapshotTemplate("))
	if !strings.Contains(body, "prepTemplateGuest(sandboxID, keepPageCache)") {
		t.Fatal("snapshotTemplate no longer preps its guest through prepTemplateGuest(sandboxID, keepPageCache)")
	}
	if strings.Contains(body, "prepGuestForSnapshot(") {
		t.Fatal("snapshotTemplate calls prepGuestForSnapshot directly: a browser template's page cache is dropped again")
	}
	if pause, prep := strings.Index(body, `"pause"`), strings.Index(body, "prepTemplateGuest("); pause < 0 || prep > pause {
		t.Fatal("the guest prep must run before the pause")
	}
	handler := srcOf(t, "main.go")
	i := strings.Index(handler, `case "template.snapshot":`)
	if i < 0 {
		t.Fatal(`case "template.snapshot" not found in main.go`)
	}
	c := handler[i:]
	if j := strings.Index(c[1:], "\n\tcase "); j > 0 {
		c = c[:j+1]
	}
	if !strings.Contains(c, "var p templateSnapshotReq") || !strings.Contains(c, "snapshotTemplate(p.SandboxID, p.TemplateName, p.KeepPageCache, p.Densify, p.Compact, p.ZeroHoles)") {
		t.Fatal("template.snapshot no longer decodes templateSnapshotReq and passes KeepPageCache to snapshotTemplate")
	}
}

// The control plane re-bakes, once, a browser snapshot that a host advertising
// templatePageCacheV reports without the mark (seedBaker.ts pageCacheRebakeStep):
// one an older agent baked with the cache dropped. So the mark must reach the
// heartbeat, and so must the capability, on every beat.

func TestScanSnapshotTemplatesReportsThePageCacheMark(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	complete := []string{"meta.json", "config.json", "state.json", "memory-ranges", "rootfs-template.ext4"}
	mk := func(name string, files []string, mark bool) {
		d := filepath.Join(dataRoot, "snapshot-templates", name)
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		for _, f := range files {
			if err := os.WriteFile(filepath.Join(d, f), []byte("{}"), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		if mark {
			if err := markPageCacheKept(d); err != nil {
				t.Fatal(err)
			}
		}
	}
	without := func(f string) []string {
		var out []string
		for _, c := range complete {
			if c != f {
				out = append(out, c)
			}
		}
		return out
	}
	mk("stateful-kept", complete, true)
	mk("stateful-dropped", complete, false)
	mk("stateful-mid-build", without("meta.json"), true) // no meta.json yet: not a snapshot
	// meta.json there, but a file a restore opens is gone: listed, every create on
	// this host would restore into a cold boot, and nothing would bake it again.
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs-template.ext4"} {
		mk("stateful-no-"+f, without(f), true)
	}

	got := map[string]bool{}
	for _, e := range scanSnapshotTemplates() {
		got[e.Name] = e.PageCacheKept
	}
	if len(got) != 2 || !got["stateful-kept"] || got["stateful-dropped"] {
		t.Fatalf("scan = %v, want only the two complete snapshots, stateful-kept marked and stateful-dropped not", got)
	}
	// On the wire an unmarked entry is exactly what an older agent sent.
	b, _ := json.Marshal(snapshotTemplateEntry{Name: "stateful-dropped"})
	if string(b) != `{"name":"stateful-dropped"}` {
		t.Fatalf("unmarked entry marshals as %s", b)
	}
	b, _ = json.Marshal(snapshotTemplateEntry{Name: "stateful-kept", PageCacheKept: true})
	if string(b) != `{"name":"stateful-kept","pageCacheKept":true}` {
		t.Fatalf("marked entry marshals as %s", b)
	}
}

func TestEveryBeatAdvertisesTemplatePageCacheV(t *testing.T) {
	// volBeatFields is what every beat calls, the short ones too (the snapshot
	// orphan sweep's probe, the secret republish); a volV beat without the field
	// drops the capability on the control plane.
	body := map[string]any{}
	volBeatFields(body)
	if body["templatePageCacheV"] != templatePageCacheV || templatePageCacheV < 1 {
		t.Fatalf("templatePageCacheV = %v, want %d", body["templatePageCacheV"], templatePageCacheV)
	}
	if _, ok := body["volV"]; !ok {
		t.Fatal("volBeatFields no longer sends volV, which the control plane's drop rule keys on")
	}
	for _, f := range []string{"main.go", "snapshot_orphan_sweep.go", "secretlease.go"} {
		if !strings.Contains(stripComments(srcOf(t, f)), "volBeatFields(body)") {
			t.Fatalf("%s builds a heartbeat without volBeatFields(body)", f)
		}
	}
}

// A restore that races a drop of its template (template.drop_snapshot for a
// re-bake) must fail before it makes a jail, with the exact message the control
// plane's cold-boot fallback matches (apps/api restoreColdFallback.ts).
func TestRestoreCloneOfAMissingTemplateFailsBeforeAJail(t *testing.T) {
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = old })
	snap := filepath.Join(dataRoot, "snapshot-templates", "stateful-tpl_gone")
	jail := filepath.Join(dataRoot, "vms", "sbx_gone")

	_, err := restoreClone("sbx_gone", "stateful-tpl_gone", 2, 2048, nil, nil)
	want := "snapshot-template stateful-tpl_gone missing meta: open " + filepath.Join(snap, "meta.json") + ": no such file or directory"
	if err == nil || err.Error() != want {
		t.Fatalf("no template: err = %v, want %q", err, want)
	}

	// Dropped mid-way: meta, config and state still there, memory-ranges gone.
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{"meta.json", "config.json", "state.json"} {
		if err := os.WriteFile(filepath.Join(snap, f), []byte("{}"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	_, err = restoreClone("sbx_gone", "stateful-tpl_gone", 2, 2048, nil, nil)
	want = "snapshot-template stateful-tpl_gone missing memory-ranges: stat " + filepath.Join(snap, "memory-ranges") + ": no such file or directory"
	if err == nil || err.Error() != want {
		t.Fatalf("memory-ranges gone: err = %v, want %q", err, want)
	}
	if err := os.WriteFile(filepath.Join(snap, "memory-ranges"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	_, err = restoreClone("sbx_gone", "stateful-tpl_gone", 2, 2048, nil, nil)
	want = "snapshot-template stateful-tpl_gone missing rootfs-template.ext4: stat " + filepath.Join(snap, "rootfs-template.ext4") + ": no such file or directory"
	if err == nil || err.Error() != want {
		t.Fatalf("rootfs gone: err = %v, want %q", err, want)
	}
	if _, serr := os.Stat(jail); !os.IsNotExist(serr) {
		t.Fatalf("a restore of a missing template made a jail (%v): the cold create would trip over it", serr)
	}
}

func TestSnapshotTemplateMarksAKeptCacheBeforeMetaJSON(t *testing.T) {
	body := stripComments(funcBody(t, srcOf(t, "snapshot.go"), "func snapshotTemplate("))
	mark, meta := strings.Index(body, "markPageCacheKept(snapDir)"), strings.Index(body, `"meta.json"`)
	if mark < 0 || meta < 0 || mark > meta {
		t.Fatal("snapshotTemplate must write the page-cache mark before meta.json, which makes the snapshot visible")
	}
	if !strings.Contains(body[:mark], "if keepPageCache {") {
		t.Fatal("the page-cache mark must be written only for a keepPageCache snapshot")
	}
}
