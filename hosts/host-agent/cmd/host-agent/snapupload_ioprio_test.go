package main

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// The stop-snap CAS read is idle-classed only when explicitly enabled, so the
// stop path's default behaviour is unchanged until an operator opts a host in.
func TestSnapUploadLowerIOPriorityDefaultOff(t *testing.T) {
	t.Setenv("PT_SNAP_UPLOAD_IDLE_IO", "")
	if snapUploadLowerIOPriority() != nil {
		t.Fatal("expected nil (best-effort) hook with PT_SNAP_UPLOAD_IDLE_IO unset")
	}
	t.Setenv("PT_SNAP_UPLOAD_IDLE_IO", "0")
	if snapUploadLowerIOPriority() != nil {
		t.Fatal("expected nil hook with PT_SNAP_UPLOAD_IDLE_IO=0")
	}
	t.Setenv("PT_SNAP_UPLOAD_IDLE_IO", "true")
	if snapUploadLowerIOPriority() != nil {
		t.Fatal("only the exact value \"1\" enables idle-class; anything else is OFF")
	}
}

func TestSnapUploadLowerIOPriorityOptIn(t *testing.T) {
	t.Setenv("PT_SNAP_UPLOAD_IDLE_IO", "1")
	if snapUploadLowerIOPriority() == nil {
		t.Fatal("expected a non-nil idle-class hook with PT_SNAP_UPLOAD_IDLE_IO=1")
	}
}

// Source guard: both CAS uploads in uploadVMDirToS3 must keep the
// LowerIOPriority hook. Dropping it on either one silently returns that image's
// whole-disk hash-read to best-effort — the regression this change exists to
// prevent — and the compiler cannot catch an omitted optional struct field.
func TestUploadVMDirKeepsLowerIOPriorityHook(t *testing.T) {
	src, err := os.ReadFile("snapshot_s3.go")
	if err != nil {
		t.Fatalf("read snapshot_s3.go: %v", err)
	}
	fn := extractFunc(string(src), "func uploadVMDirToS3(")
	if fn == "" {
		t.Fatal("could not locate uploadVMDirToS3 in snapshot_s3.go")
	}
	uploads := strings.Count(fn, "cas.ChunkAndUpload(")
	if uploads != 2 {
		t.Fatalf("expected 2 cas.ChunkAndUpload calls (rootfs + memory), found %d", uploads)
	}
	hooks := strings.Count(fn, "LowerIOPriority: snapUploadLowerIOPriority()")
	if hooks != 2 {
		t.Fatalf("expected both CAS uploads to wire LowerIOPriority, found %d", hooks)
	}
}

// extractFunc returns the source of the function whose signature starts with
// marker, from the marker to its closing brace at column 0 (gofmt guarantees
// the terminating "}" of a top-level func sits in column 0).
func extractFunc(src, marker string) string {
	i := strings.Index(src, marker)
	if i < 0 {
		return ""
	}
	rest := src[i:]
	if loc := regexp.MustCompile(`(?m)^\}`).FindStringIndex(rest); loc != nil {
		return rest[:loc[1]]
	}
	return rest
}
