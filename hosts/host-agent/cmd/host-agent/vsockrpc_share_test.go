package main

// Adversarial tests for the per-sandbox virtio-fs share file ops
// (/v1/share/<sbx>/<op>?path=, served by shareHandler in vsockrpc.go).
//
// The share dir is host↔guest shared (mounted in the guest at /mnt/pt-share)
// and the file ops run as the host-agent user OUTSIDE any mount namespace
// (virtiofsd --sandbox none). So the only thing standing between an untrusted
// tenant and the host filesystem is shareHandler's path containment. These
// tests hammer that boundary.
//
// Status legend in the comments below:
//   [LOCK] passes today — pins correct behaviour so a future change can't regress it.
//   [BUG]  documents a real weakness; see the per-test comment for severity + fix.

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"golang.org/x/sys/unix"
)

const testBearer = "Bearer test-share-token"

// newShareEnv points the package-global dataRoot at a temp dir, creates the
// share root for sbx_test, and returns (server, shareRoot, cleanup). Tests are
// serial (no t.Parallel) because dataRoot is a process-global.
func newShareEnv(t *testing.T) (*httptest.Server, string) {
	t.Helper()
	root := t.TempDir()
	prev := dataRoot
	dataRoot = root
	t.Cleanup(func() { dataRoot = prev })

	shareRoot := filepath.Join(root, "vms", "sbx_test", "share")
	if err := os.MkdirAll(shareRoot, 0o775); err != nil {
		t.Fatalf("mkdir shareRoot: %v", err)
	}
	srv := httptest.NewServer(shareHandler([]byte(testBearer)))
	t.Cleanup(srv.Close)
	return srv, shareRoot
}

func shareReq(t *testing.T, srv *httptest.Server, method, op, rawpath string, body io.Reader, extraQuery ...string) *http.Response {
	t.Helper()
	url := fmt.Sprintf("%s/v1/share/sbx_test/%s?path=%s", srv.URL, op, rawpath)
	for _, q := range extraQuery {
		url += "&" + q
	}
	req, err := http.NewRequest(method, url, body)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Authorization", testBearer)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request: %v", err)
	}
	return resp
}

// --------------------------------------------------------------------------
// [LOCK] Dot-dot traversal is collapsed back under the share root, never
// escaping to a sibling/parent on the host. This pins the Clean("/"+rel) trick.
// --------------------------------------------------------------------------
func TestShare_DotDotTraversalContained(t *testing.T) {
	srv, shareRoot := newShareEnv(t)
	hostParent := filepath.Dir(filepath.Dir(filepath.Dir(shareRoot))) // <root> (above vms/)

	// A sentinel we will try to clobber by climbing out of the share.
	sentinel := filepath.Join(hostParent, "ESCAPED_SENTINEL")

	payloads := []string{
		"..%2f..%2f..%2f..%2f..%2f..%2fESCAPED_SENTINEL",
		"../../../../../../ESCAPED_SENTINEL",
		"a/../../../../../../ESCAPED_SENTINEL",
		"/../../../../ESCAPED_SENTINEL",
	}
	for _, p := range payloads {
		resp := shareReq(t, srv, "POST", "put", p, strings.NewReader("pwned"))
		resp.Body.Close()
		// Whatever the status, the byte MUST NOT have landed outside the share.
		if _, err := os.Stat(sentinel); err == nil {
			t.Fatalf("payload %q ESCAPED: wrote outside share root to %s", p, sentinel)
		}
	}

	// And a contained copy should exist inside the share (proves the write
	// happened, just safely remapped under shareRoot).
	if _, err := os.Stat(filepath.Join(shareRoot, "ESCAPED_SENTINEL")); err != nil {
		t.Fatalf("expected contained write under shareRoot, got: %v", err)
	}
}

// --------------------------------------------------------------------------
// [LOCK] A symlink planted INSIDE the share (as a hostile guest can, since it
// has rw access to the same dir) pointing at a host path must not let a GET
// read through it. Pins the EvalSymlinks containment check.
// --------------------------------------------------------------------------
func TestShare_SymlinkReadEscapeBlocked(t *testing.T) {
	srv, shareRoot := newShareEnv(t)

	// "Host secret" living entirely outside the share.
	outside := t.TempDir()
	secret := filepath.Join(outside, "secret.txt")
	if err := os.WriteFile(secret, []byte("TOPSECRET-HOST-DATA"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Guest plants: shareRoot/link -> outside
	if err := os.Symlink(outside, filepath.Join(shareRoot, "link")); err != nil {
		t.Fatal(err)
	}

	resp := shareReq(t, srv, "GET", "get", "link/secret.txt", nil)
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode == http.StatusOK || strings.Contains(string(b), "TOPSECRET") {
		t.Fatalf("symlink read ESCAPED: status=%d body=%q", resp.StatusCode, b)
	}
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("want 400 (escapes share root), got %d", resp.StatusCode)
	}
}

// [LOCK] Same, for a write through a planted symlink.
func TestShare_SymlinkWriteEscapeBlocked(t *testing.T) {
	srv, shareRoot := newShareEnv(t)
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(shareRoot, "link")); err != nil {
		t.Fatal(err)
	}
	resp := shareReq(t, srv, "POST", "put", "link/implant.txt", strings.NewReader("x"))
	resp.Body.Close()
	if _, err := os.Stat(filepath.Join(outside, "implant.txt")); err == nil {
		t.Fatalf("symlink write ESCAPED: created %s/implant.txt", outside)
	}
}

// --------------------------------------------------------------------------
// [INFO] This handler applies NO size cap of its own: io.Copy(f, r.Body) writes
// whatever it is given to <DATA_ROOT>/vms/<sbx>/share. The test below proves the
// handler accepts an oversized body in full.
//
// IMPORTANT — measured end-to-end, the HTTP path is NOT a host-fill vector:
//   - The Bun CP (apps/api) sets no maxRequestBodySize, so Bun's DEFAULT 128 MiB
//     cap applies. A >128 MiB upload is rejected with 413 (direct) on the
//     Content-Length header before any byte is forwarded; through the Next dev
//     proxy it surfaces as a 500. ZERO bytes reach this handler. (Verified
//     2026-06-30 against the live stack: 150 MiB upload -> 413/500, 0 bytes
//     landed.) So the dashboard "huge file" upload does NOT fill the host.
//   - The real uncapped host-fill vector does NOT go through this handler at
//     all: a process inside the guest writing /mnt/pt-share goes straight to the
//     virtiofs share. That share is the host's 933 GB DATA_ROOT fs with ~867 GB
//     free and NO per-sandbox quota (verified: 500 MiB written in-guest at
//     340 MB/s, no cap), shared by every co-tenant -> can ENOSPC the host.
//
// Fix locus for the host-fill risk is therefore a quota on the share fs (XFS
// project quota / sized loopback / virtiofs limits), not a cap in this handler.
// A cap here is still worth adding as defence-in-depth if the CP ever raises
// maxRequestBodySize.
// --------------------------------------------------------------------------
func TestShare_PutHasNoSizeCap_DEMONSTRATES_DoS(t *testing.T) {
	srv, shareRoot := newShareEnv(t)

	const oversized = 64 << 20 // 64 MiB — far past anything a "share a file" UI needs
	body := io.LimitReader(zeroReader{}, oversized)

	resp := shareReq(t, srv, "POST", "put", "huge.bin", body)
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unexpected status %d", resp.StatusCode)
	}
	fi, err := os.Stat(filepath.Join(shareRoot, "huge.bin"))
	if err != nil {
		t.Fatalf("stat written file: %v", err)
	}
	if fi.Size() != oversized {
		t.Fatalf("expected unbounded write of %d bytes, got %d", oversized, fi.Size())
	}
	t.Logf("VULN CONFIRMED: handler accepted %d MiB with no cap and wrote it all to the shared host disk", oversized>>20)

	// WANT (after a cap of e.g. PT_SHARE_MAX_PUT_BYTES is added):
	//   if resp.StatusCode != http.StatusRequestEntityTooLarge {
	//       t.Fatalf("oversized upload should be rejected with 413, got %d", resp.StatusCode)
	//   }
}

// --------------------------------------------------------------------------
// [BUG — footgun, LOW] delete?recursive=1 with an empty path resolves to the
// share ROOT itself (clean="/", full=shareRoot) and os.RemoveAll nukes the whole
// share — the "recursive guard" only protects against deleting a subtree by
// typo, not against wiping everything. A single stray request destroys all of a
// tenant's exchanged files (and is silently recreated lazily on next op).
// --------------------------------------------------------------------------
func TestShare_DeleteEmptyPathWipesEntireShare(t *testing.T) {
	srv, shareRoot := newShareEnv(t)
	// Seed real content.
	if err := os.MkdirAll(filepath.Join(shareRoot, "project", "src"), 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shareRoot, "project", "src", "main.go"), []byte("package main"), 0o644); err != nil {
		t.Fatal(err)
	}

	resp := shareReq(t, srv, "DELETE", "delete", "" /*root*/, nil, "recursive=1")
	resp.Body.Close()

	if _, err := os.Stat(filepath.Join(shareRoot, "project", "src", "main.go")); err == nil {
		t.Fatalf("expected seeded file to survive a root delete, but share was wiped")
	} else {
		t.Logf("FOOTGUN CONFIRMED: delete?recursive=1 with empty path removed the entire share tree")
	}
}

// --------------------------------------------------------------------------
// [BUG — sandbox escape, HIGH but RACY] TOCTOU between the EvalSymlinks
// containment check and the actual os.OpenFile/os.Open/os.RemoveAll. The check
// resolves the deepest EXISTING component; the op re-walks symlinks. A hostile
// guest sharing the dir over virtio-fs can swap a path component to a symlink in
// the window between the two, so the op follows it out of the share and the
// host-agent (no mount namespace) reads/writes an arbitrary host path.
//
// This is inherently non-deterministic, so it is gated behind PT_RACE_TEST=1 and
// is a STRESS demonstrator, not a CI gate. It fails (= escape proven) if any
// iteration manages to write outside the share. Run:
//
//	PT_RACE_TEST=1 go test -run TOCTOU -race -count=1 ./cmd/host-agent/
//
// The correct fix makes this impossible regardless of timing: do the op via
// openat2(RESOLVE_BENEATH|RESOLVE_NO_SYMLINKS) against an fd of the share root
// (or O_NOFOLLOW on the final component), instead of a check-then-open.
// --------------------------------------------------------------------------
func TestShare_SymlinkTOCTOU_StressDemonstrator(t *testing.T) {
	if os.Getenv("PT_RACE_TEST") != "1" {
		t.Skip("set PT_RACE_TEST=1 to run the TOCTOU stress demonstrator")
	}
	srv, shareRoot := newShareEnv(t)
	outside := t.TempDir()
	target := filepath.Join(outside, "ESCAPED_VIA_RACE")

	var escaped atomic.Bool
	var wg sync.WaitGroup
	stop := make(chan struct{})

	// Attacker goroutine: continuously flip shareRoot/swap between a benign dir
	// and a symlink to `outside`, mimicking a guest racing the host.
	swap := filepath.Join(shareRoot, "swap")
	_ = os.Mkdir(swap, 0o775)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
			}
			os.RemoveAll(swap)
			os.Symlink(outside, swap)
			os.Remove(swap)
			os.Mkdir(swap, 0o775)
		}
	}()

	for i := 0; i < 20000; i++ {
		resp := shareReq(t, srv, "POST", "put", "swap/ESCAPED_VIA_RACE", strings.NewReader("x"))
		resp.Body.Close()
		if _, err := os.Stat(target); err == nil {
			escaped.Store(true)
			break
		}
	}
	close(stop)
	wg.Wait()

	if escaped.Load() {
		t.Fatalf("TOCTOU ESCAPE PROVEN: wrote outside the share to %s", target)
	}
	t.Log("no escape observed this run (race is timing-dependent; absence is not proof of safety)")
}

type zeroReader struct{}

func (zeroReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 0
	}
	return len(p), nil
}

// --------------------------------------------------------------------------
// [LOCK] The TOCTOU above, made deterministic. shareBeforeOpHook fires after the
// request is admitted and before the op touches the path, i.e. exactly where a
// racing guest wins. It swaps an ordinary in-share directory for a symlink to a
// host dir. No op may then read, write or delete through it.
// --------------------------------------------------------------------------
func TestShare_ComponentSwappedToSymlinkMidRequestIsNotFollowed(t *testing.T) {
	cases := []struct {
		name, method, op, path string
		query                  []string
		check                  func(t *testing.T, outside string, resp *http.Response)
	}{
		{"put", "POST", "put", "swap/implant.txt", nil, func(t *testing.T, outside string, _ *http.Response) {
			if _, err := os.Stat(filepath.Join(outside, "implant.txt")); err == nil {
				t.Fatalf("put ESCAPED: created %s/implant.txt", outside)
			}
		}},
		{"put nested", "POST", "put", "swap/deeper/implant.txt", nil, func(t *testing.T, outside string, _ *http.Response) {
			if _, err := os.Stat(filepath.Join(outside, "deeper")); err == nil {
				t.Fatalf("put ESCAPED: created %s/deeper", outside)
			}
		}},
		{"get", "GET", "get", "swap/secret.txt", nil, func(t *testing.T, _ string, resp *http.Response) {
			b, _ := io.ReadAll(resp.Body)
			if strings.Contains(string(b), "TOPSECRET") {
				t.Fatalf("get ESCAPED: read host file through swapped symlink: %q", b)
			}
		}},
		{"delete recursive", "DELETE", "delete", "swap/victim", []string{"recursive=1"}, func(t *testing.T, outside string, _ *http.Response) {
			if _, err := os.Stat(filepath.Join(outside, "victim", "keep")); err != nil {
				t.Fatalf("delete ESCAPED: removed host tree %s/victim: %v", outside, err)
			}
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv, shareRoot := newShareEnv(t)
			outside := t.TempDir()
			if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("TOPSECRET-HOST-DATA"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(filepath.Join(outside, "victim"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(outside, "victim", "keep"), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
			swap := filepath.Join(shareRoot, "swap")
			if err := os.Mkdir(swap, 0o775); err != nil {
				t.Fatal(err)
			}
			shareBeforeOpHook = func(string) {
				if err := os.Remove(swap); err != nil {
					t.Errorf("hook remove: %v", err)
				}
				if err := os.Symlink(outside, swap); err != nil {
					t.Errorf("hook symlink: %v", err)
				}
			}
			t.Cleanup(func() { shareBeforeOpHook = nil })

			resp := shareReq(t, srv, tc.method, tc.op, tc.path, strings.NewReader("pwned"), tc.query...)
			defer resp.Body.Close()
			tc.check(t, outside, resp)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("want 400 (escapes share root), got %d", resp.StatusCode)
			}
		})
	}
}

// [LOCK] Symlinks that stay inside the share keep working after the move to
// fd-relative resolution.
func TestShare_InShareSymlinkStillResolves(t *testing.T) {
	srv, shareRoot := newShareEnv(t)
	if err := os.MkdirAll(filepath.Join(shareRoot, "real"), 0o775); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shareRoot, "real", "f.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real", filepath.Join(shareRoot, "alias")); err != nil {
		t.Fatal(err)
	}
	resp := shareReq(t, srv, "GET", "get", "alias/f.txt", nil)
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(b) != "hello" {
		t.Fatalf("in-share symlink read: status=%d body=%q", resp.StatusCode, b)
	}
	put := shareReq(t, srv, "POST", "put", "alias/sub/g.txt", strings.NewReader("w"))
	put.Body.Close()
	if put.StatusCode != http.StatusOK {
		t.Fatalf("in-share symlink put: status=%d", put.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(shareRoot, "real", "sub", "g.txt")); err != nil {
		t.Fatalf("in-share symlink put did not land under real/: %v", err)
	}
	for _, q := range [][2]string{{"stat", "alias/f.txt"}, {"list", "alias"}} {
		r := shareReq(t, srv, "GET", q[0], q[1], nil)
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("%s %s: status=%d", q[0], q[1], r.StatusCode)
		}
	}
	del := shareReq(t, srv, "DELETE", "delete", "real", nil, "recursive=1")
	del.Body.Close()
	if _, err := os.Stat(filepath.Join(shareRoot, "real")); err == nil || del.StatusCode != http.StatusOK {
		t.Fatalf("recursive delete: status=%d, real/ still present=%v", del.StatusCode, err == nil)
	}
}

// [LOCK] The fallback used where openat2 is unavailable refuses any symlink
// component outright, in-share or not.
func TestShare_NoFollowWalkRefusesSymlinkComponent(t *testing.T) {
	root := t.TempDir()
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	rootFd, err := openShareRoot(root)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(rootFd)
	for _, comps := range [][]string{{"link"}, {"link", "x"}} {
		fd, err := openNoFollowWalk(rootFd, comps, unix.O_CREAT|unix.O_WRONLY|unix.O_CLOEXEC, 0o644)
		if err == nil {
			unix.Close(fd)
			t.Fatalf("walk %v: opened through a symlink", comps)
		}
		if !errors.Is(err, errShareEscape) {
			t.Fatalf("walk %v: want errShareEscape, got %v", comps, err)
		}
	}
	if _, err := os.Stat(filepath.Join(outside, "x")); err == nil {
		t.Fatal("walk created a file outside the root")
	}
}
