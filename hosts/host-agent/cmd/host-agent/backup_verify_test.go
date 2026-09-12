package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// A backup is the copy you reach for when the host it came from is gone. It is
// therefore the same shape of promise sandbox.archive makes, and it used to be
// made without checking: tar exited 0, the bytes went to S3, backup_state went
// 'completed', and nothing had ever read the tar structure back. A short tar
// compressed faithfully passes both tar's exit code and `zstd -t`, so the first
// reader is the failover restore — at which point the source host is gone too.
//
// These tests build real archives and corrupt them the way the compressor can
// corrupt them, rather than asserting a belief about tar.

// stagedBackup writes a plausible staging pair (a multi-MiB "rootfs" + the tiny
// meta.json the restore needs) and returns the dir plus both member names.
func stagedBackup(t *testing.T) (dir, rootfs, meta string) {
	t.Helper()
	dir = t.TempDir()
	rootfs, meta = "sbx_test.rootfs.ext4", "sbx_test.meta.json"
	// Compressible but not trivially so, and big enough that cutting 8 KiB off
	// the tar removes real payload and not just padding.
	blob := []byte(strings.Repeat("platinum-rootfs-block-0123456789abcdef", 128*1024))
	if err := os.WriteFile(filepath.Join(dir, rootfs), blob, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, meta),
		[]byte(`{"sandboxId":"sbx_test","format":"rootfs+meta-v1"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	return dir, rootfs, meta
}

func TestStageBackupTarball_AcceptsAGoodCapture(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir, rootfs, meta := stagedBackup(t)
	bkPath := filepath.Join(dir, "sbx_test.tar.zst")
	if err := stageBackupTarball(dir, bkPath, rootfs, meta); err != nil {
		t.Fatalf("a good capture must stage cleanly: %v", err)
	}
	// Both members must actually be in there — a restore needs the meta to know
	// which template to fresh-boot against.
	out, err := exec.Command("sh", "-c",
		"zstd -dc -- \""+bkPath+"\" | tar -tf -").CombinedOutput()
	if err != nil {
		t.Fatalf("listing the staged backup failed: %v: %s", err, out)
	}
	for _, want := range []string{rootfs, meta} {
		if !strings.Contains(string(out), want) {
			t.Fatalf("staged backup is missing %q; listing was:\n%s", want, out)
		}
	}
}

// THE REGRESSION. The compressor produces a SHORT TAR inside a perfectly valid
// zstd frame — the exact shape that reached production on the archive path. tar
// exits 0 and `zstd -t` is happy, so nothing before the verify could see it.
//
// The corruption is injected by shadowing zstd on PATH with a shim that drops
// the tail of the stream it is handed and then compresses the rest faithfully.
// That is a real pipeline producing a real bad artifact, not a truncated file:
// the compressed frame is intact and complete, which is precisely why this class
// of failure survived to a customer restore.
func TestStageBackupTarball_RejectsAShortTarThatCompressedCleanly(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	realZstd, err := exec.LookPath("zstd")
	if err != nil {
		t.Skip("needs zstd")
	}
	// `head -c -N` (all but the last N bytes) is a GNU extension; without it we
	// cannot build the artifact this test is about.
	if err := exec.Command("sh", "-c", "printf abcdef | head -c -2 > /dev/null").Run(); err != nil {
		t.Skip("needs GNU head -c -N")
	}

	dir, rootfs, meta := stagedBackup(t)
	shimDir := t.TempDir()
	shim := "#!/bin/sh\n" +
		"# Decompression must stay honest: the verify itself shells out to zstd.\n" +
		"case \"$1\" in -d*) exec " + realZstd + " \"$@\" ;; esac\n" +
		"# Compression: swallow the end-of-archive blocks, compress the rest cleanly.\n" +
		"head -c -8192 | exec " + realZstd + " \"$@\"\n"
	if err := os.WriteFile(filepath.Join(shimDir, "zstd"), []byte(shim), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))

	bkPath := filepath.Join(dir, "sbx_test.tar.zst")
	stageErr := stageBackupTarball(dir, bkPath, rootfs, meta)

	// Precondition: the artifact is exactly the deceptive kind. The frame is
	// valid, so every check we had before this one accepts it.
	if out, zerr := exec.Command(realZstd, "-t", bkPath).CombinedOutput(); zerr != nil {
		t.Fatalf("precondition failed: zstd -t rejected the archive (%v: %s) — "+
			"this test only means something while the FRAME is intact", zerr, out)
	}
	if stageErr == nil {
		t.Fatal("a short tar staged clean: this backup would have been reported " +
			"complete and only failed on the failover restore")
	}
	if !strings.Contains(stageErr.Error(), "verify") {
		t.Fatalf("error should name the verify step, got: %v", stageErr)
	}
}

// A missing member is tar's own failure and must stay distinguishable from a
// verify failure: one means "nothing was captured", the other "what we captured
// is unreadable".
func TestStageBackupTarball_SurfacesTarFailure(t *testing.T) {
	if !haveTool(t, "zstd") || !haveTool(t, "tar") {
		t.Skip("needs tar + zstd")
	}
	dir, rootfs, meta := stagedBackup(t)
	os.Remove(filepath.Join(dir, meta))
	err := stageBackupTarball(dir, filepath.Join(dir, "sbx_test.tar.zst"), rootfs, meta)
	if err == nil {
		t.Fatal("tar could not read a member and the capture was still accepted")
	}
	if !strings.Contains(err.Error(), "backup tar") {
		t.Fatalf("error should name the tar step, got: %v", err)
	}
}

// ---------------------------------------------------------------------------
// "Is the archive in object storage?" — a HEAD that never answered is not a no.
//
// sandbox.archive treats "source gone + no object in S3" as unrecoverable, and
// the control plane terminalizes that sandbox (deleted_at, "data lost"). Feeding
// a transient S3 failure into that decision deletes sandboxes whose tarball is
// sitting intact in the bucket. These drive the REAL s3.Client against a real
// HTTP server so the mapping from wire behaviour to verdict is what is tested,
// not a hand-written error value.

func statClient(t *testing.T, h http.HandlerFunc) *s3.Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c, err := s3.New(s3.Config{
		Endpoint:  strings.TrimPrefix(srv.URL, "http://"),
		Region:    "fr-par", // set, so minio skips the bucket-location round trip
		Bucket:    "platinum-test",
		AccessKey: "AK", SecretKey: "SK",
		Prefix: "local",
		UseSSL: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// classifyVia runs a real HEAD and returns the verdict. The budget stands in for
// the 30 s ceiling the archive path gives the call; retryable statuses are kept
// short here because what is under test is the verdict, not how long we wait.
func classifyVia(t *testing.T, c *s3.Client, budget time.Duration) archiveExistence {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), budget)
	defer cancel()
	size, _, exists, err := c.Stat(ctx, c.Key("archives", "sbx_test.tar.zst"))
	return classifyArchiveStat(size, exists, err)
}

func TestClassifyArchiveStat_PresentAbsentUnknown(t *testing.T) {
	cases := []struct {
		name   string
		budget time.Duration
		h      http.HandlerFunc
		want   archiveExistence
	}{
		{
			// The redelivery case: the archive really is up there.
			name: "200 with bytes is present", budget: 10 * time.Second,
			h: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Length", "8589934592")
				w.Header().Set("ETag", `"deadbeef-127"`)
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.WriteHeader(200)
			},
			want: archivePresent,
		},
		{
			// The only answer that may be read as "gone".
			name: "404 is absent", budget: 10 * time.Second,
			h:    func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(404) },
			want: archiveAbsent,
		},
		{
			// A key with no bytes restores nothing, so it is not an archive.
			name: "200 with zero bytes is absent", budget: 10 * time.Second,
			h: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Length", "0")
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.WriteHeader(200)
			},
			want: archiveAbsent,
		},
		{
			// Bucket down / gateway blip. Says nothing about the object.
			name: "503 is unknown", budget: 1500 * time.Millisecond,
			h:    func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) },
			want: archiveUnknown,
		},
		{
			name: "500 is unknown", budget: 1500 * time.Millisecond,
			h:    func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(500) },
			want: archiveUnknown,
		},
		{
			// Scaleway throttling under an archive storm — the exact condition in
			// which many sandboxes are being archived at once.
			name: "429 SlowDown is unknown", budget: 1500 * time.Millisecond,
			h: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Retry-After", "1")
				w.WriteHeader(429)
			},
			want: archiveUnknown,
		},
		{
			// 403 — expired or rotated credentials. The object is fine; we simply
			// are not allowed to look.
			name: "403 is unknown", budget: 1500 * time.Millisecond,
			h:    func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(403) },
			want: archiveUnknown,
		},
		{
			// The HEAD hangs and our deadline expires: the boundary case that used
			// to be indistinguishable from a 404.
			name: "timeout is unknown", budget: 400 * time.Millisecond,
			h: func(w http.ResponseWriter, r *http.Request) {
				<-r.Context().Done()
			},
			want: archiveUnknown,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := classifyVia(t, statClient(t, tc.h), tc.budget)
			if got != tc.want {
				t.Fatalf("verdict = %d, want %d", got, tc.want)
			}
		})
	}
}

// Connection refused: nothing on the other end at all.
func TestClassifyArchiveStat_UnreachableEndpointIsUnknown(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	endpoint := strings.TrimPrefix(srv.URL, "http://")
	srv.Close() // the port is now dead
	c, err := s3.New(s3.Config{
		Endpoint: endpoint, Region: "fr-par", Bucket: "platinum-test",
		AccessKey: "AK", SecretKey: "SK", Prefix: "local",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := classifyVia(t, c, 1500*time.Millisecond); got != archiveUnknown {
		t.Fatalf("an unreachable endpoint gave verdict %d, want unknown (%d)", got, archiveUnknown)
	}
}

// The three verdicts must stay distinct values: collapsing unknown into absent
// is the bug, and it is a one-character edit away.
func TestClassifyArchiveStat_UnknownIsNotAbsent(t *testing.T) {
	if archiveUnknown == archiveAbsent || archivePresent == archiveAbsent {
		t.Fatal("archive verdicts collapsed onto the same value")
	}
}

// reconcileStuckArchive terminalizes a sandbox whose archive error matches
// "cannot stat". A retryable error we forward from object storage must not be
// able to trip that by accident.
func TestScrubDataLostMarker(t *testing.T) {
	cases := []struct {
		in       error
		wantKept string // substance that must survive
	}{
		{errors.New("Head \"https://s3.fr-par.scw.cloud/x\": context deadline exceeded"), "deadline exceeded"},
		{errors.New("503 SlowDown: Please reduce your request rate"), "SlowDown"},
		// A backend that happens to phrase its 5xx this way must not be able to
		// talk the control plane into deleting the sandbox.
		{errors.New("500 InternalError: cannot stat backing volume"), "backing volume"},
		{errors.New("cannot  STAT object"), "object"},
	}
	for _, tc := range cases {
		got := scrubDataLostMarker(tc.in)
		if strings.Contains(strings.ToLower(got), "cannot stat") {
			t.Fatalf("scrubbed message still matches the CP's data-lost pattern: %q", got)
		}
		if dataLostMarker.MatchString(got) {
			t.Fatalf("scrubbed message still matches the marker regexp: %q", got)
		}
		if !strings.Contains(got, tc.wantKept) {
			t.Fatalf("scrub dropped the diagnosis: %q lost %q", got, tc.wantKept)
		}
	}
	if scrubDataLostMarker(nil) != "" {
		t.Fatal("nil error must render empty, not \"<nil>\"")
	}
	// And the message the archive path actually emits stays clear of the pattern.
	msg := fmt.Sprintf("archive s3 head: could not determine whether s3://b/k exists: %s",
		scrubDataLostMarker(errors.New("RequestTimeout: cannot stat")))
	if strings.Contains(strings.ToLower(msg), "cannot stat") {
		t.Fatalf("emitted error message would terminalize the sandbox: %q", msg)
	}
}
