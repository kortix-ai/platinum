package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// The test binary doubles as a fake client: run as pt-sharedfs (a hard
// link, so /proc/<pid>/exe names it as the agent expects) with
// PT_TEST_FAKE_SHAREDFS set, `mount -h` prints help (with -cred when
// PT_TEST_FAKE_SHAREDFS_CRED=1), and `mount` exits at once refused
// ("fail"), serves until stopped ("sleep"), or asks what is mounted at its
// path, as soon as that is there ("asks").
func init() {
	mode := os.Getenv("PT_TEST_FAKE_SHAREDFS")
	if mode == "" || len(os.Args) < 2 || os.Args[1] != "mount" {
		return
	}
	for _, a := range os.Args[2:] {
		if a == "-h" {
			fmt.Println("  -vol string")
			if os.Getenv("PT_TEST_FAKE_SHAREDFS_CRED") == "1" {
				fmt.Println("  -cred string")
			}
			os.Exit(2)
		}
	}
	if mode == "fail" {
		fmt.Fprintln(os.Stderr, "sharedfs mount: metad: access: a credential is required")
		os.Exit(1)
	}
	for root := os.Args[len(os.Args)-1]; mode == "asks"; time.Sleep(time.Millisecond) {
		if sharedfsMounted(root) {
			var st syscall.Statfs_t
			syscall.Statfs(root, &st)
			break
		}
	}
	time.Sleep(30 * time.Second)
	os.Exit(0)
}

// sharedfsLoopRig points the agent at a temp data root and the fake client.
func sharedfsLoopRig(t *testing.T, withCred bool, mode string) {
	t.Helper()
	dir := t.TempDir()
	bin := filepath.Join(dir, "bin", "pt-sharedfs")
	os.MkdirAll(filepath.Dir(bin), 0o755)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Link(self, bin); err != nil {
		b, rerr := os.ReadFile(self)
		if rerr != nil {
			t.Fatal(rerr)
		}
		if err := os.WriteFile(bin, b, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PT_TEST_FAKE_SHAREDFS", mode)
	if withCred {
		t.Setenv("PT_TEST_FAKE_SHAREDFS_CRED", "1")
	} else {
		t.Setenv("PT_TEST_FAKE_SHAREDFS_CRED", "0")
	}
	prevRoot, prevBin, prevMetad, prevHost, prevCP := dataRoot, sharedfsBin, sharedfsMetad, hostID, cpURL
	volClientMu.Lock()
	prevC := volClientV
	volClientV = nil
	volClientMu.Unlock()
	wasLoaded := volShareLoaded.Swap(true)
	dataRoot, sharedfsBin, sharedfsMetad, hostID = filepath.Join(dir, "data"), bin, "127.0.0.1:1", "host_loop"
	sharedfsCredFlag.Lock()
	sharedfsCredFlag.mt = time.Time{}
	sharedfsCredFlag.Unlock()
	reset := func() {
		volSharesMu.Lock()
		volShares = map[string]map[string]volShareAtt{}
		volShareListening = map[string]bool{}
		volSharesMu.Unlock()
		sharedfsMu.Lock()
		sharedfsBackoffs = map[string]*sharedfsBackoff{}
		sharedfsRefusedNoted = map[string]bool{}
		sharedfsMu.Unlock()
		sharedfsCredMu.Lock()
		sharedfsCredRefused = map[string]bool{}
		sharedfsCredMu.Unlock()
	}
	reset()
	t.Cleanup(func() {
		for _, v := range sharedfsRunning() {
			sharedfsStop(v)
		}
		sharedfsReattaching.Wait() // they read what is put back below
		reset()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		volShareLoaded.Store(wasLoaded)
		dataRoot, sharedfsBin, sharedfsMetad, hostID, cpURL = prevRoot, prevBin, prevMetad, prevHost, prevCP
		sharedfsCredFlag.Lock()
		sharedfsCredFlag.mt = time.Time{}
		sharedfsCredFlag.Unlock()
	})
}

func sharedfsWaitExit(t *testing.T, vol string) {
	t.Helper()
	for i := 0; sharedfsAlive(vol) > 0; i++ {
		if i > 200 {
			t.Fatal("the client did not exit")
		}
		time.Sleep(25 * time.Millisecond)
	}
}

func sharedfsPidFile(vol string) string {
	b, _ := os.ReadFile(sharedfsSlotPidFile(vol, sharedfsCurrent(vol)))
	return string(b)
}

// A client refused at every hello exits before it mounts. The supervisor
// starts it again after a growing delay, not on every 30 s reconcile; a boot
// waiting on the mount still starts it at once.
func TestSharedfsClientThatNeverMountsBacksOff(t *testing.T) {
	const vol = "vol_neverMounts"
	sharedfsLoopRig(t, false, "fail")

	if err := sharedfsStart(vol, false); err != nil {
		t.Fatal(err)
	}
	first := sharedfsPidFile(vol)
	sharedfsWaitExit(t, vol)
	// The first exit: started again on the next reconcile, as before.
	if err := sharedfsStart(vol, false); err != nil {
		t.Fatal(err)
	}
	second := sharedfsPidFile(vol)
	if second == first {
		t.Fatal("not started again after its first exit")
	}
	sharedfsWaitExit(t, vol)
	// Now it waits out the delay.
	if err := sharedfsStart(vol, false); err != nil {
		t.Fatal(err)
	}
	if sharedfsPidFile(vol) != second {
		t.Fatal("the supervisor restarted a client that keeps exiting without waiting")
	}
	sharedfsMu.Lock()
	b := *sharedfsBackoffs[vol]
	sharedfsMu.Unlock()
	if b.fails != 1 || time.Until(b.next) < 20*time.Second {
		t.Fatalf("backoff %+v, want 1 failure and ~30 s to wait", b)
	}
	// An attach or a boot does not wait.
	if err := sharedfsStart(vol, true); err != nil {
		t.Fatal(err)
	}
	if sharedfsPidFile(vol) == second {
		t.Fatal("a boot waiting on the mount did not start the client")
	}
	sharedfsMu.Lock()
	b = *sharedfsBackoffs[vol]
	sharedfsMu.Unlock()
	if b.fails != 2 || time.Until(b.next) < 50*time.Second {
		t.Fatalf("backoff %+v, want 2 failures and ~60 s to wait", b)
	}
	sharedfsWaitExit(t, vol)
	sharedfsStop(vol)
	sharedfsMu.Lock()
	_, kept := sharedfsBackoffs[vol]
	sharedfsMu.Unlock()
	if kept {
		t.Fatal("a stop kept the backoff")
	}
}

// The prod loop (2026-11-27): a resume failed on this host and went back to
// the host it came from; its jail directory here was reaped, but its
// attachment stayed in the registry, and the control plane, which sees no
// attachment of the volume here, issued no credential. The client was
// started every 30 s and refused at every hello. Now: no client while the
// control plane refuses one, a client once it vouches, and the attachment
// (and its client) gone with the sandbox's directory.
func TestSharedfsReconcileFollowsTheControlPlaneAndTheSandbox(t *testing.T) {
	const vol, sbx = "vol_loop", "sbx_LOOP"
	sharedfsLoopRig(t, true, "sleep")
	var vouch atomic.Bool
	var asked atomic.Int32
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b struct{ VolumeIds []string }
		json.NewDecoder(r.Body).Decode(&b)
		asked.Add(1)
		creds := []map[string]any{}
		if vouch.Load() {
			now := time.Now().Unix()
			for _, v := range b.VolumeIds {
				creds = append(creds, map[string]any{"volumeId": v, "mode": "rw", "token": fakeSharedfsCred("rw", now, now+600, "n")})
			}
		}
		json.NewEncoder(w).Encode(map[string]any{"credentials": creds})
	}))
	defer cp.Close()
	cpURL = cp.URL
	if err := os.MkdirAll(jailDirFor(sbx), 0o700); err != nil {
		t.Fatal(err)
	}
	volShareSet(sbx, []volShareAtt{{AttachmentID: "vm_1", VolumeID: vol, MountPath: "/drives/me", Kind: sharedfsKind}})

	for range 3 {
		sharedfsReconcile()
	}
	if pid := sharedfsAlive(vol); pid > 0 {
		t.Fatalf("a client (pid %d) was started for a volume the control plane issued no credential for", pid)
	}
	if !sharedfsRefused(vol) || asked.Load() != 3 {
		t.Fatalf("refused %v after %d asks, want refused and asked on every reconcile", sharedfsRefused(vol), asked.Load())
	}
	var ce *vold.CodedError
	if err := sharedfsReady(t.Context(), vol); !errors.As(err, &ce) || ce.Code != "sharedfs_not_vouched" {
		t.Fatalf("a boot waiting on a refused volume: %v, want sharedfs_not_vouched at once", err)
	}

	vouch.Store(true)
	sharedfsReconcile()
	if sharedfsAlive(vol) == 0 || sharedfsRefused(vol) {
		t.Fatalf("no client once the control plane vouched (refused %v)", sharedfsRefused(vol))
	}

	// The sandbox's directory leaves the host: its attachment and its
	// volume's client go with it.
	if err := os.RemoveAll(jailDirFor(sbx)); err != nil {
		t.Fatal(err)
	}
	sharedfsReconcile()
	if got := volSharesOf(sbx); len(got) != 0 {
		t.Fatalf("attachments of a sandbox no longer here kept: %+v", got)
	}
	if pid := sharedfsAlive(vol); pid > 0 {
		t.Fatalf("the client (pid %d) of a volume nothing here names kept running", pid)
	}
}
