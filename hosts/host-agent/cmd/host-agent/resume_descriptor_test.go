package main

import (
	"archive/tar"
	"bytes"
	"strings"
	"testing"
	"time"
)

func validResumeDescriptorFixture() (string, SnapRefs, ResumeDescriptorV2) {
	sandboxID := "sbx_descriptor_test"
	generation := "1786663000123-0123456789abcdef0123456789abcdef"
	prefix := "dev/vms/" + sandboxID + "/generations/" + generation
	refs := SnapRefs{
		RootfsManifestKey: prefix + "/rootfs.manifest", RootfsSizeBytes: 8 << 30,
		MemManifestKey: prefix + "/memory.manifest", MemSizeBytes: 4 << 30,
		SidecarS3Key: prefix + "/sidecar.tar", SidecarSizeBytes: 4096,
		S3Bucket: "platinum-test", DescriptorKey: prefix + "/resume-v2.json",
		DescriptorETag: "descriptor-etag", Generation: generation,
	}
	descriptor := ResumeDescriptorV2{
		Version: resumeDescriptorVersion, SandboxID: sandboxID, Generation: generation,
		CreatedAt: time.Now().UTC().Add(-time.Minute), S3Bucket: refs.S3Bucket,
		Rootfs: resumeDescriptorObject{ManifestKey: refs.RootfsManifestKey, ManifestSHA256: strings.Repeat("a", 64), LogicalSize: refs.RootfsSizeBytes, ChunkSize: 1 << 20},
		Memory: resumeDescriptorObject{ManifestKey: refs.MemManifestKey, ManifestSHA256: strings.Repeat("b", 64), LogicalSize: refs.MemSizeBytes, ChunkSize: 1 << 20},
	}
	descriptor.Sidecar.Key = refs.SidecarS3Key
	descriptor.Sidecar.SHA256 = strings.Repeat("c", 64)
	descriptor.Sidecar.Size = refs.SidecarSizeBytes
	return sandboxID, refs, descriptor
}

func TestNewResumeGenerationIsUniqueAndCanonical(t *testing.T) {
	seen := map[string]struct{}{}
	for i := 0; i < 128; i++ {
		generation, err := newResumeGeneration()
		if err != nil {
			t.Fatal(err)
		}
		if !resumeGenerationPattern.MatchString(generation) {
			t.Fatalf("generation %q is not canonical", generation)
		}
		if _, duplicate := seen[generation]; duplicate {
			t.Fatalf("duplicate generation %q", generation)
		}
		seen[generation] = struct{}{}
	}
}

func TestValidateResumeDescriptorPinsEveryObject(t *testing.T) {
	sandboxID, refs, descriptor := validResumeDescriptorFixture()
	if err := validateResumeDescriptor(sandboxID, refs, descriptor); err != nil {
		t.Fatalf("valid descriptor rejected: %v", err)
	}

	cases := map[string]func(*SnapRefs, *ResumeDescriptorV2){
		"sandbox": func(_ *SnapRefs, d *ResumeDescriptorV2) { d.SandboxID = "sbx_other" },
		"generation": func(_ *SnapRefs, d *ResumeDescriptorV2) {
			d.Generation = "1786663000123-ffffffffffffffffffffffffffffffff"
		},
		"bucket":        func(_ *SnapRefs, d *ResumeDescriptorV2) { d.S3Bucket = "other" },
		"root key":      func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Rootfs.ManifestKey += ".other" },
		"memory size":   func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Memory.LogicalSize++ },
		"manifest sha":  func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Memory.ManifestSHA256 = strings.Repeat("g", 64) },
		"sidecar sha":   func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Sidecar.SHA256 = strings.Repeat("A", 64) },
		"sidecar bound": func(_ *SnapRefs, d *ResumeDescriptorV2) { d.Sidecar.Size = maxResumeSidecarBytes + 1 },
		"future time":   func(_ *SnapRefs, d *ResumeDescriptorV2) { d.CreatedAt = time.Now().UTC().Add(10 * time.Minute) },
		"missing etag":  func(r *SnapRefs, _ *ResumeDescriptorV2) { r.DescriptorETag = "" },
		"cross-sandbox key": func(r *SnapRefs, _ *ResumeDescriptorV2) {
			r.DescriptorKey = strings.ReplaceAll(r.DescriptorKey, sandboxID, "sbx_other")
		},
	}
	for name, mutate := range cases {
		t.Run(name, func(t *testing.T) {
			r, d := refs, descriptor
			mutate(&r, &d)
			if err := validateResumeDescriptor(sandboxID, r, d); err == nil {
				t.Fatal("mutated descriptor was accepted")
			}
		})
	}
}

func tarBody(t *testing.T, entries []struct {
	name     string
	typeflag byte
	body     string
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	tw := tar.NewWriter(&buf)
	for _, entry := range entries {
		h := &tar.Header{Name: entry.name, Typeflag: entry.typeflag, Mode: 0o644, Size: int64(len(entry.body))}
		if err := tw.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if entry.typeflag == tar.TypeReg || entry.typeflag == tar.TypeRegA {
			if _, err := tw.Write([]byte(entry.body)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestUntarResumeSidecarRejectsUnexpectedDuplicateAndNonRegularEntries(t *testing.T) {
	valid := []struct {
		name     string
		typeflag byte
		body     string
	}{
		{"config.json", tar.TypeReg, `{}`},
		{"state.json", tar.TypeReg, `{}`},
		{"stop-meta.json", tar.TypeReg, `{}`},
	}
	if err := untarBytesInto(tarBody(t, valid), t.TempDir()); err != nil {
		t.Fatalf("valid sidecar rejected: %v", err)
	}
	for name, entries := range map[string][]struct {
		name     string
		typeflag byte
		body     string
	}{
		"unexpected": {{"../escape", tar.TypeReg, "x"}},
		"duplicate":  {{"config.json", tar.TypeReg, "x"}, {"config.json", tar.TypeReg, "y"}},
		"symlink":    {{"config.json", tar.TypeSymlink, ""}},
	} {
		t.Run(name, func(t *testing.T) {
			if err := untarBytesInto(tarBody(t, entries), t.TempDir()); err == nil {
				t.Fatal("unsafe sidecar accepted")
			}
		})
	}
}
