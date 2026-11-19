package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// diskOnlyRefsFixture is validResumeDescriptorFixture's generation with its
// memory image dropped, the shape apps/api/src/migration.ts
// unarchiveSnapRefsPayloadFor sends for a row archiveMemoryDrop.ts touched.
func diskOnlyRefsFixture() (string, SnapRefs, ResumeDescriptorV2) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	refs.MemManifestKey, refs.MemSizeBytes = "", 0
	refs.DiskOnly = true
	return sandboxID, refs, descriptor
}

// The control plane drops no memory reference until every host advertises 2
// (apps/api/src/archiveTarballReap.ts DISK_ONLY_UNARCHIVE_WIRE_VERSION). A host
// that can restore disk-only refs and does not say so only stalls the drop; one
// that says so and cannot leaves a row nothing restores.
func TestUnarchiveWireVersionAdvertisesDiskOnlyRestores(t *testing.T) {
	if UnarchiveRefsWireVersion < 2 {
		t.Fatalf("UnarchiveRefsWireVersion is %d; this binary restores disk-only refs and must advertise 2", UnarchiveRefsWireVersion)
	}
}

func TestUnarchiveRefsModePicksTheRestoreTheRefsAskFor(t *testing.T) {
	_, full, _ := validResumeDescriptorFixture()
	_, diskOnly, _ := diskOnlyRefsFixture()
	contradictory := full
	contradictory.DiskOnly = true // marked disk-only and still carrying RAM
	lostMemory := full
	lostMemory.MemManifestKey, lostMemory.MemSizeBytes = "", 0 // NOT marked: incomplete, not disk-only
	noRootfs := diskOnly
	noRootfs.RootfsManifestKey = ""
	for name, tc := range map[string]struct {
		refs *SnapRefs
		want string
	}{
		"no refs":                    {nil, unarchiveFromTarball},
		"full refs":                  {&full, unarchiveFromFullRefs},
		"disk-only refs":             {&diskOnly, unarchiveFromDiskOnly},
		"disk-only carrying memory":  {&contradictory, unarchiveFromTarball},
		"memory missing, not marked": {&lostMemory, unarchiveFromTarball},
		"disk-only without a rootfs": {&noRootfs, unarchiveFromTarball},
	} {
		if got := unarchiveRefsMode(tc.refs); got != tc.want {
			t.Errorf("%s: unarchiveRefsMode = %q, want %q", name, got, tc.want)
		}
	}
}

func TestDiskOnlyEnvelopePinsWhatTheColdBootReads(t *testing.T) {
	sandboxID, refs, _ := diskOnlyRefsFixture()
	if err := validateDiskOnlyResumeRefsEnvelope(sandboxID, refs); err != nil {
		t.Fatalf("valid disk-only refs rejected: %v", err)
	}
	if err := validateResumeRefsEnvelope(sandboxID, refs); err != nil {
		t.Fatalf("dispatcher rejected valid disk-only refs: %v", err)
	}
	// A disk-only generation must never pass as a memory resume.
	if err := validateImmutableResumeRefsEnvelope(sandboxID, refs); err == nil {
		t.Fatal("the memory-resume envelope accepted disk-only refs")
	}
	for name, mutate := range map[string]func(*SnapRefs){
		"not marked":         func(r *SnapRefs) { r.DiskOnly = false },
		"carries memory key": func(r *SnapRefs) { r.MemManifestKey = strings.Replace(r.RootfsManifestKey, "rootfs", "memory", 1) },
		"carries memory size": func(r *SnapRefs) {
			r.MemSizeBytes = 4 << 30
		},
		"no descriptor":    func(r *SnapRefs) { r.DescriptorKey = "" },
		"no etag":          func(r *SnapRefs) { r.DescriptorETag = "" },
		"no sidecar":       func(r *SnapRefs) { r.SidecarS3Key = "" },
		"no bucket":        func(r *SnapRefs) { r.S3Bucket = "" },
		"zero rootfs size": func(r *SnapRefs) { r.RootfsSizeBytes = 0 },
		"huge sidecar":     func(r *SnapRefs) { r.SidecarSizeBytes = maxResumeSidecarBytes + 1 },
		"bad generation":   func(r *SnapRefs) { r.Generation = "not-a-generation" },
		"rootfs of another sandbox": func(r *SnapRefs) {
			r.RootfsManifestKey = strings.ReplaceAll(r.RootfsManifestKey, sandboxID, "sbx_other")
		},
		"sidecar of another generation": func(r *SnapRefs) {
			r.SidecarS3Key = strings.ReplaceAll(r.SidecarS3Key, r.Generation, "1786663000123-ffffffffffffffffffffffffffffffff")
		},
		"descriptor key shape": func(r *SnapRefs) { r.DescriptorKey = strings.TrimSuffix(r.DescriptorKey, "resume-v2.json") + "x.json" },
	} {
		t.Run(name, func(t *testing.T) {
			r := refs
			mutate(&r)
			if err := validateDiskOnlyResumeRefsEnvelope(sandboxID, r); err == nil {
				t.Fatal("unsafe disk-only refs were accepted")
			}
		})
	}
}

func TestDiskOnlyDescriptorIgnoresOnlyTheMemoryEntry(t *testing.T) {
	sandboxID, refs, descriptor := diskOnlyRefsFixture()
	if err := validateDiskOnlyResumeDescriptor(sandboxID, refs, descriptor); err != nil {
		t.Fatalf("valid descriptor rejected for a disk-only restore: %v", err)
	}
	// The full check refuses it: the refs carry no memory pointer.
	if err := validateResumeDescriptor(sandboxID, refs, descriptor); err == nil {
		t.Fatal("the memory-resume descriptor check accepted refs without memory")
	}
	// The memory entry is not read, so whatever it says does not matter...
	d := descriptor
	d.Memory = resumeDescriptorObject{}
	if err := validateDiskOnlyResumeDescriptor(sandboxID, refs, d); err != nil {
		t.Fatalf("disk-only restore depended on the memory entry: %v", err)
	}
	// ...but everything the restore does read is pinned.
	for name, mutate := range map[string]func(*ResumeDescriptorV2){
		"sandbox":      func(d *ResumeDescriptorV2) { d.SandboxID = "sbx_other" },
		"generation":   func(d *ResumeDescriptorV2) { d.Generation = "1786663000123-ffffffffffffffffffffffffffffffff" },
		"bucket":       func(d *ResumeDescriptorV2) { d.S3Bucket = "other" },
		"rootfs key":   func(d *ResumeDescriptorV2) { d.Rootfs.ManifestKey += ".other" },
		"rootfs size":  func(d *ResumeDescriptorV2) { d.Rootfs.LogicalSize++ },
		"rootfs sha":   func(d *ResumeDescriptorV2) { d.Rootfs.ManifestSHA256 = strings.Repeat("g", 64) },
		"rootfs chunk": func(d *ResumeDescriptorV2) { d.Rootfs.ChunkSize = 0 },
		"sidecar key":  func(d *ResumeDescriptorV2) { d.Sidecar.Key += ".other" },
		"sidecar size": func(d *ResumeDescriptorV2) { d.Sidecar.Size++ },
		"sidecar sha":  func(d *ResumeDescriptorV2) { d.Sidecar.SHA256 = strings.Repeat("A", 64) },
		"version":      func(d *ResumeDescriptorV2) { d.Version = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			d := descriptor
			mutate(&d)
			if err := validateDiskOnlyResumeDescriptor(sandboxID, refs, d); err == nil {
				t.Fatal("mutated descriptor was accepted for a disk-only restore")
			}
		})
	}
}

func TestDowngradeSidecarToDiskOnlyKeepsTheStopAndDropsTheImage(t *testing.T) {
	jail := t.TempDir()
	snapDir := filepath.Join(jail, "stop-snap")
	if err := os.MkdirAll(snapDir, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"config.json":    `{"cpus":{"boot_vcpus":2},"memory":{"size":1073741824}}`,
		"state.json":     `{"device_manager":{"id":"fixture"}}`,
		"memory-hot":     "hot pages",
		"vol-meta.json":  `[]`,
		"stop-meta.json": `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-1234","rootfs":"/var/platinum/data/vms/sbx/rootfs.ext4","cpu":2,"ram_mb":1024,"cid":1234,"fs_frozen":true,"future_field":"kept"}`,
	} {
		if err := os.WriteFile(filepath.Join(snapDir, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := downgradeSidecarToDiskOnly(snapDir, diskOnlyShape{Cpu: 8, RamMb: 8192, Cid: 99}); err != nil {
		t.Fatalf("downgrade: %v", err)
	}
	ents, _ := os.ReadDir(snapDir)
	if len(ents) != 1 || ents[0].Name() != "stop-meta.json" {
		names := []string{}
		for _, e := range ents {
			names = append(names, e.Name())
		}
		t.Fatalf("stop-snap holds %v; want only stop-meta.json", names)
	}
	var fields map[string]any
	b, _ := os.ReadFile(filepath.Join(snapDir, "stop-meta.json"))
	if err := json.Unmarshal(b, &fields); err != nil {
		t.Fatal(err)
	}
	if fields["disk_only"] != true || fields["fs_frozen"] != nil {
		t.Fatalf("stop-meta is not a disk-only stop: %s", b)
	}
	// The archived stop's own shape wins over the payload's fallback.
	if fields["cpu"] != float64(2) || fields["ram_mb"] != float64(1024) || fields["cid"] != float64(1234) || fields["ip"] != "10.42.0.2" {
		t.Fatalf("stop-meta lost the stop's identity or shape: %s", b)
	}
	if fields["future_field"] != "kept" {
		t.Fatalf("an unknown stop-meta field was dropped: %s", b)
	}
	// Nothing left claims a RAM image.
	if saved, known := stopMemorySaved(jail); !known || saved {
		t.Fatalf("stopMemorySaved = (%t, %t); want (false, true)", saved, known)
	}
}

func TestDowngradeSidecarFillsAMissingShapeOrRefuses(t *testing.T) {
	write := func(t *testing.T, meta string) string {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "stop-meta.json"), []byte(meta), 0o644); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	old := `{"ip":"10.42.0.2","mac":"02:00:00:00:00:02","tap":"pt-tap-7","rootfs":"/r"}`
	dir := write(t, old)
	if err := downgradeSidecarToDiskOnly(dir, diskOnlyShape{Cpu: 4, RamMb: 4096, Cid: 77}); err != nil {
		t.Fatalf("an older stop-meta with the payload's shape was refused: %v", err)
	}
	var m stopSnapMeta
	b, _ := os.ReadFile(filepath.Join(dir, "stop-meta.json"))
	_ = json.Unmarshal(b, &m)
	if !m.DiskOnly || m.Cpu != 4 || m.RamMb != 4096 || m.Cid != 77 {
		t.Fatalf("payload shape not applied: %+v", m)
	}
	// Neither the stop-meta nor the payload knows the shape: a 0-vCPU cold boot
	// is a failed start, so the downgrade refuses and the caller falls back.
	if err := downgradeSidecarToDiskOnly(write(t, old), diskOnlyShape{}); err == nil {
		t.Fatal("downgraded a stop with no cpu/ram to cold-boot with")
	}
}
