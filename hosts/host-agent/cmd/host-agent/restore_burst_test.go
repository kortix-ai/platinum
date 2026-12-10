package main

import (
	"errors"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// stubVerifyProbes replaces verifyGuestOnIP's dial and neighbour read, and
// counts the neighbour reads (each one an `ip neigh` process in production).
func stubVerifyProbes(t *testing.T, dial func(string) (net.Conn, error), neigh string) (dialed *[]string, neighReads *int) {
	t.Helper()
	prevDial, prevNeigh := verifyDial, verifyNeigh
	var addrs []string
	reads := 0
	verifyDial = func(addr string) (net.Conn, error) { addrs = append(addrs, addr); return dial(addr) }
	verifyNeigh = func(string) string { reads++; return neigh }
	t.Cleanup(func() { verifyDial, verifyNeigh = prevDial, prevNeigh })
	return &addrs, &reads
}

// A dial to the guest's new address that connects, or that the guest refuses
// with a reset, proves the guest holds the address: the restore passes the
// verify without an `ip neigh` process. On main every round ran one whatever
// the dial said and judged by its lladdr alone; the stub here reads FAILED, so
// main's verify reads it and fails within the 40 ms deadline.
func TestVerifyTakesAConnectOrARefusalAsProofWithoutIPNeigh(t *testing.T) {
	// A real refusal, from the kernel: a loopback port nothing listens on.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	closed := ln.Addr().String()
	ln.Close()
	_, refused := net.DialTimeout("tcp", closed, time.Second)
	if !errors.Is(refused, syscall.ECONNREFUSED) {
		t.Skipf("no ECONNREFUSED from a closed loopback port here: %v", refused)
	}
	for _, tc := range []struct {
		name string
		dial func(string) (net.Conn, error)
	}{
		{"connected", func(string) (net.Conn, error) { c, s := net.Pipe(); s.Close(); return c, nil }},
		{"refused", func(string) (net.Conn, error) { return nil, refused }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dialed, reads := stubVerifyProbes(t, tc.dial, "10.42.1.2 dev pt-br0 FAILED")
			if err := verifyGuestOnIP("sbx_verify", "10.42.1.2", "02:42:00:00:01:02", false, 40*time.Millisecond); err != nil {
				t.Fatalf("a %s dial was not taken as proof: %v", tc.name, err)
			}
			if *reads != 0 {
				t.Fatalf("ran the neighbour check %d times after a %s dial, want 0", *reads, tc.name)
			}
			if len(*dialed) != 1 || (*dialed)[0] != "10.42.1.2:8000" {
				t.Fatalf("dialed %v, want [10.42.1.2:8000]", *dialed)
			}
		})
	}
}

// A dial that times out, or reports the address unreachable, proves nothing:
// the verify reads the neighbour table exactly as before and passes only on a
// resolved lladdr.
func TestVerifyStillReadsTheNeighbourTableWhenTheDialProvesNothing(t *testing.T) {
	timedOut := &net.OpError{Op: "dial", Net: "tcp", Err: os.ErrDeadlineExceeded}
	unreachable := &net.OpError{Op: "dial", Net: "tcp", Err: os.NewSyscallError("connect", syscall.EHOSTUNREACH)}

	_, reads := stubVerifyProbes(t, func(string) (net.Conn, error) { return nil, timedOut },
		"10.42.1.2 dev pt-br0 lladdr 02:42:00:00:01:02 REACHABLE")
	if err := verifyGuestOnIP("sbx_verify", "10.42.1.2", "02:42:00:00:01:02", false, 40*time.Millisecond); err != nil {
		t.Fatalf("a resolved neighbour after a timed-out dial must pass: %v", err)
	}
	if *reads != 1 {
		t.Fatalf("neighbour reads after a timed-out dial: %d, want 1", *reads)
	}

	_, reads = stubVerifyProbes(t, func(string) (net.Conn, error) { return nil, unreachable }, "10.42.1.2 dev pt-br0 FAILED")
	err := verifyGuestOnIP("sbx_verify", "10.42.1.2", "02:42:00:00:01:02", false, 40*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "guest never reachable") {
		t.Fatalf("an unreachable dial and a FAILED neighbour must fail the verify, got %v", err)
	}
	if *reads < 1 {
		t.Fatal("an unreachable dial skipped the neighbour check")
	}
	for _, e := range []error{timedOut, unreachable} {
		if verifyDialReachedGuest(e) {
			t.Fatalf("%v taken as proof", e)
		}
	}
}

// A warm fork's wait for its guest's agent retries its vsock connect as often
// as waitForGuestReady does (guestReadyDialPause, 5 ms), not at the 20 ms
// vsockRetryPause of callers whose guest already answered. On main it used
// dialGuestForSandbox, i.e. 20 ms.
func TestRestoreCloneReadyDialRetriesAtTheReadyPause(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func restoreCloneFrom(")
	if !strings.Contains(fn, "dialGuestForSandboxWithPause(sandboxID, guestPort, postRestoreTimeout, guestReadyDialPause)") {
		t.Fatal("restoreCloneFrom's post-restore agent wait does not retry at guestReadyDialPause")
	}
	if strings.Contains(fn, "dialGuestForSandbox(sandboxID, guestPort, postRestoreTimeout)") {
		t.Fatal("restoreCloneFrom still waits for its agent at vsockRetryPause")
	}
	ready := funcBody(t, readSource(t, "vsockclient.go"), "func waitForGuestReady(")
	if !strings.Contains(ready, "guestReadyDialPause") {
		t.Fatal("waitForGuestReady and the restore wait no longer share one retry pause")
	}
	if guestReadyDialPause != 5*time.Millisecond || guestReadyDialPause >= vsockRetryPause {
		t.Fatalf("guestReadyDialPause = %v, want 5ms (below vsockRetryPause %v)", guestReadyDialPause, vsockRetryPause)
	}
}

// chownTreeForCH hands the CH user only what it does not own yet. Every warm
// fork walks its template directory through it; on main every path was
// lchowned on every restore, already owned or not.
func TestChownTreeForCHSkipsWhatTheCHUserAlreadyOwns(t *testing.T) {
	dir := t.TempDir()
	for _, f := range []string{"config.json", "state.json", "memory-ranges", "rootfs-template.ext4", "hot/list"} {
		p := filepath.Join(dir, f)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(filepath.Join(dir, "memory-ranges"), filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}
	var all []string
	_ = filepath.WalkDir(dir, func(p string, _ fs.DirEntry, err error) error {
		if err == nil {
			all = append(all, p)
		}
		return nil
	})

	t.Setenv(chUIDEnv, "platinum-vmm")
	t.Setenv(chUIDPerVMEnv, "")
	prevLookup, prevLchown := chUIDLookup, chLchown
	t.Cleanup(func() { chUIDLookup, chLchown = prevLookup, prevLchown })
	var calls []string
	chLchown = func(p string, uid, gid int) error { calls = append(calls, p); return nil }

	// The CH user is whoever owns the files: nothing to hand over.
	me, myGID := os.Getuid(), os.Getgid()
	chUIDLookup = func(string) (int, int, bool) { return me, myGID, true }
	chownTreeForCH(dir)
	if len(calls) != 0 {
		t.Fatalf("lchowned %d paths the CH user already owns: %v", len(calls), calls)
	}

	// Same uid, another gid: every path, the symlink itself included, is handed over.
	chUIDLookup = func(string) (int, int, bool) { return me, myGID + 1, true }
	chownTreeForCH(dir)
	if len(calls) != len(all) {
		t.Fatalf("lchowned %d of %d paths owned by another gid: %v", len(calls), len(all), calls)
	}
}
