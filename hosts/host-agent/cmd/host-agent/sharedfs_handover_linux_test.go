package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// sharedfsTestRig sets this agent up against a real metad (in memory) and
// an in-process volume daemon, for the client of vol; it returns the
// client binary (SHAREDFS_TEST_BIN). It skips without the binary or root.
func sharedfsTestRig(t *testing.T, vol string) []byte {
	t.Helper()
	src := os.Getenv("SHAREDFS_TEST_BIN")
	if src == "" {
		t.Skip("SHAREDFS_TEST_BIN is not set")
	}
	if os.Geteuid() != 0 {
		t.Skip("needs root to mount FUSE")
	}
	orig, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("/tmp", "sfh-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })

	// metad on a loopback address of its own: the client finds its chunk
	// port at <metad host>:7601.
	// It requires credentials ("cred"), so both slots' clients must present
	// the one this agent fetched from the (fake) control plane.
	ip := fmt.Sprintf("127.%d.%d.%d", 1+rand.Intn(250), rand.Intn(250), 1+rand.Intn(250))
	const secret = "handover-test-secret-0123456789"
	metad := exec.Command(src, "metad", "-kv", "mem", "-listen", ip+":7600", "-http", ip+":7601",
		"-chunks", filepath.Join(dir, "chunks"), "-fsync=false", "-allow", "cred,any")
	metad.Env = append(os.Environ(), "SFS_FILES_TOKEN="+secret)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b struct{ VolumeIds []string }
		json.NewDecoder(r.Body).Decode(&b)
		var creds []map[string]any
		for _, v := range b.VolumeIds {
			creds = append(creds, map[string]any{"volumeId": v, "mode": "rw", "token": testMintSharedfsCred(secret, hostID, v, "rw", 600)})
		}
		json.NewEncoder(w).Encode(map[string]any{"credentials": creds})
	}))
	prevCP := cpURL
	cpURL = cp.URL
	t.Cleanup(func() { cp.Close(); cpURL = prevCP })
	mlog, _ := os.Create(filepath.Join(dir, "metad.log"))
	metad.Stdout, metad.Stderr = mlog, mlog
	if err := metad.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { metad.Process.Kill(); metad.Wait() })
	for i := 0; ; i++ {
		c, err := net.Dial("tcp", ip+":7600")
		if err == nil {
			c.Close()
			break
		}
		if i > 200 {
			t.Fatalf("metad: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}

	// The volume daemon's share routes, in process.
	shares := vold.NewShares(nodefs.Config{})
	sock := filepath.Join(dir, "vold.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: shares}
	go srv.Serve(ln)
	volClientMu.Lock()
	prevC := volClientV
	volClientV = vold.NewClient(sock)
	volClientMu.Unlock()

	prevRoot, prevMetad, prevBin, prevHost := dataRoot, sharedfsMetad, sharedfsBin, hostID
	dataRoot = filepath.Join(dir, "data")
	sharedfsMetad = ip + ":7600"
	sharedfsBin = filepath.Join(dir, "bin", "pt-sharedfs")
	hostID = "host_handover_test"
	prevWait := sharedfsHandoverMountWait
	sharedfsHandoverMountWait = 20 * time.Second
	t.Cleanup(func() {
		sharedfsStop(vol)
		// the retire watchers read the globals restored below; the stop
		// ended their clients, so they return within a poll
		sharedfsRetiring.Wait()
		sharedfsReattaching.Wait()
		srv.Close()
		volClientMu.Lock()
		volClientV = prevC
		volClientMu.Unlock()
		dataRoot, sharedfsMetad, sharedfsBin, hostID = prevRoot, prevMetad, prevBin, prevHost
		sharedfsHandoverMountWait = prevWait
		sharedfsHandoverMu.Lock()
		delete(sharedfsHandoverFailed, vol)
		sharedfsHandoverMu.Unlock()
	})
	t.Cleanup(func() {
		if t.Failed() {
			for _, slot := range []string{sharedfsSlotA, sharedfsSlotB} {
				b, _ := os.ReadFile(filepath.Join(sharedfsSlotDir(vol, slot), "client.log"))
				t.Logf("--- slot %s client.log:\n%s", slot, b)
			}
		}
	})
	return orig
}

// The supervisor's handover with real clients of a real metad: a replaced
// binary that does not start leaves the old client serving; a good one
// takes the volume over, the old client exits by itself, and a second
// replacement hands it back to the first slot. Sessions moving with guests
// attached are tested in internal/nodefs (TestRerootOntoANewSharedfsClient).
//
//	SHAREDFS_TEST_BIN=/path/to/sharedfs go test ./cmd/host-agent -run SharedfsHandover
func TestSharedfsHandoverReplacesTheClient(t *testing.T) {
	const vol = "vol_handover"
	orig := sharedfsTestRig(t, vol)

	// install puts a binary at PT_SHAREDFS_BIN the way a deploy does: a new
	// file renamed over the old one. tag makes its bytes differ.
	install := func(data []byte, tag string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(sharedfsBin), 0o755); err != nil {
			t.Fatal(err)
		}
		tmp := sharedfsBin + ".new"
		if err := os.WriteFile(tmp, append(append([]byte{}, data...), tag...), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, sharedfsBin); err != nil {
			t.Fatal(err)
		}
	}
	waitGone := func(pid int) time.Duration {
		t.Helper()
		t0 := time.Now()
		for syscall.Kill(pid, 0) == nil {
			if exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); err != nil || !sharedfsIsClientExe(exe) {
				break // a zombie: exited
			}
			if time.Since(t0) > 60*time.Second {
				t.Fatalf("the old client (pid %d) did not exit within 60 s", pid)
			}
			time.Sleep(50 * time.Millisecond)
		}
		return time.Since(t0)
	}
	file := func(name string) string { return filepath.Join(sharedfsRoot(vol), name) }

	install(orig, "\n#v1")
	if err := sharedfsReady(t.Context(), vol); err != nil {
		t.Fatal(err)
	}
	pid1 := sharedfsAlive(vol)
	if sharedfsCurrent(vol) != sharedfsSlotA || pid1 == 0 {
		t.Fatalf("slot %s pid %d after the first start", sharedfsCurrent(vol), pid1)
	}
	if err := os.WriteFile(file("one"), []byte("written through v1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := sharedfsHandover(vol, false); err != nil || sharedfsAlive(vol) != pid1 {
		t.Fatalf("a handover with the binary unchanged: %v, pid %d -> %d", err, pid1, sharedfsAlive(vol))
	}

	// A binary that does not start: the old client keeps serving.
	install([]byte("#!/bin/sh\nexit 1\n"), "")
	if err := sharedfsHandover(vol, false); err == nil {
		t.Fatal("a handover to a binary that exits at once reported success")
	} else {
		t.Logf("handover to a broken binary: %v", err)
	}
	if sharedfsCurrent(vol) != sharedfsSlotA || sharedfsAlive(vol) != pid1 {
		t.Fatalf("after a failed handover: slot %s pid %d, want slot a pid %d", sharedfsCurrent(vol), sharedfsAlive(vol), pid1)
	}
	if sharedfsSlotAlive(vol, sharedfsSlotB) != 0 || sharedfsMounted(sharedfsSlotRoot(vol, sharedfsSlotB)) {
		t.Fatal("the failed client left a process or a mount in slot b")
	}
	if b, err := os.ReadFile(file("one")); err != nil || string(b) != "written through v1" {
		t.Fatalf("the old client after a failed handover: %q, %v", b, err)
	}
	if err := sharedfsHandover(vol, false); err != nil {
		t.Fatalf("the failed binary was retried at once: %v", err)
	}

	// A good binary takes over; the old client exits by itself.
	install(orig, "\n#v2")
	t0 := time.Now()
	if err := sharedfsHandover(vol, false); err != nil {
		t.Fatal(err)
	}
	t.Logf("handover a -> b took %v", time.Since(t0).Round(time.Millisecond))
	pid2 := sharedfsAlive(vol)
	if sharedfsCurrent(vol) != sharedfsSlotB || pid2 == 0 || pid2 == pid1 {
		t.Fatalf("after the handover: slot %s pid %d", sharedfsCurrent(vol), pid2)
	}
	t.Logf("the old client exited %v after the handover", waitGone(pid1).Round(time.Millisecond))
	if b, err := os.ReadFile(file("one")); err != nil || string(b) != "written through v1" {
		t.Fatalf("v1's file through v2: %q, %v", b, err)
	}
	if err := os.WriteFile(file("two"), []byte("written through v2"), 0o644); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for sharedfsMounted(sharedfsSlotRoot(vol, sharedfsSlotA)) {
		if time.Now().After(deadline) {
			t.Fatal("slot a is still mounted after its client exited")
		}
		time.Sleep(50 * time.Millisecond)
	}

	// And back to slot a.
	install(orig, "\n#v3")
	if err := sharedfsHandover(vol, false); err != nil {
		t.Fatal(err)
	}
	pid3 := sharedfsAlive(vol)
	if sharedfsCurrent(vol) != sharedfsSlotA || pid3 == 0 {
		t.Fatalf("after the second handover: slot %s pid %d", sharedfsCurrent(vol), pid3)
	}
	waitGone(pid2)
	for name, want := range map[string]string{"one": "written through v1", "two": "written through v2"} {
		if b, err := os.ReadFile(file(name)); err != nil || string(b) != want {
			t.Fatalf("%s through v3: %q, %v", name, b, err)
		}
	}
}
