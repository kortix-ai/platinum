package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefstest"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
)

// A shared volume's client dies under a guest, and the first try to replace it
// does not get as far as moving the guest onto the new client's mount. The next
// look does, whoever makes it: the volume daemon knows on which mount the guest
// still is.
//
//	SHAREDFS_TEST_BIN=/path/to/sharedfs go test ./cmd/host-agent -run SharedfsGuestLeftBehind
func TestSharedfsGuestLeftBehind(t *testing.T) {
	const vol, sbx = "vol_behind", "sbx_BEHIND"
	orig := sharedfsTestRig(t, vol)
	install := func(b []byte) {
		t.Helper()
		os.MkdirAll(filepath.Dir(sharedfsBin), 0o755)
		if err := os.WriteFile(sharedfsBin+".new", b, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(sharedfsBin+".new", sharedfsBin); err != nil {
			t.Fatal(err)
		}
	}
	install(orig)
	wasLoaded := volShareLoaded.Swap(true)
	os.MkdirAll(jailDirFor(sbx), 0o700)
	volShareSet(sbx, []volShareAtt{{AttachmentID: "vm_1", VolumeID: vol, MountPath: "/shared", Kind: sharedfsKind}})
	t.Cleanup(func() {
		volShareSet(sbx, nil)
		volShareLoaded.Store(wasLoaded)
	})
	if err := sharedfsReady(t.Context(), vol); err != nil {
		t.Fatal(err)
	}

	sock := filepath.Join(dataRoot, "vsock.sock_1")
	c := volClient()
	if err := c.ShareGrants(t.Context(), map[string][]vold.ShareGrant{sock: {{ID: "vm_1", Root: sharedfsRoot(vol)}}}); err != nil {
		t.Fatal(err)
	}
	if err := c.ShareListen(t.Context(), sock); err != nil {
		t.Fatal(err)
	}
	guest, err := os.MkdirTemp("", "share-guest-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(guest)
	rl, err := nodefstest.Mount(guest, "vm_1", false, func(ctx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", sock)
	})
	if err != nil {
		t.Fatal(err)
	}
	defer rl.Close()

	kept := filepath.Join(guest, "kept")
	fd, err := unix.Open(kept, unix.O_RDWR|unix.O_CREAT|unix.O_CLOEXEC, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(fd)
	if _, err := unix.Write(fd, []byte("synced")); err != nil || unix.Fsync(fd) != nil {
		t.Fatal(err)
	}

	look := func(*testing.T) { sharedfsReconcile() }
	failed := func(*testing.T) {
		install([]byte("#!/bin/sh\nexit 1\n"))
		sharedfsReconcile()
		sharedfsReattaching.Wait()
		install(orig)
		sharedfsMu.Lock()
		sharedfsBackoffs[vol].next = time.Time{} // some time later
		sharedfsMu.Unlock()
	}
	for _, x := range []struct {
		name string
		fail func(t *testing.T) // what the first look comes to
		look func(t *testing.T) // what moves the guest
	}{
		{"its first client ends before it mounts", failed, look},
		{"the agent ends when it has started the client", func(t *testing.T) {
			if err := unix.Unmount(sharedfsRoot(vol), unix.MNT_DETACH); err != nil {
				t.Fatal(err)
			}
			sharedfsMu.Lock()
			err := sharedfsStartSlot(vol, sharedfsSlotA)
			sharedfsMu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			for i := 0; !sharedfsMounted(sharedfsRoot(vol)) && i < 200; i++ {
				time.Sleep(25 * time.Millisecond)
			}
		}, look},
		{"a sandbox gets the volume before the next look", failed, func(t *testing.T) {
			if err := sharedfsReady(t.Context(), vol); err != nil {
				t.Fatal(err)
			}
		}},
		{"the other slot serves, and the daemon knows of no move", func(t *testing.T) {
			if err := os.WriteFile(sharedfsCurrentFile(vol), []byte(sharedfsSlotB), 0o600); err != nil {
				t.Fatal(err)
			}
			sharedfsMu.Lock()
			err := sharedfsStartSlot(vol, sharedfsSlotB)
			sharedfsMu.Unlock()
			if err != nil {
				t.Fatal(err)
			}
			if err := sharedfsWaitServing(vol, sharedfsSlotB); err != nil {
				t.Fatal(err)
			}
		}, look},
	} {
		t.Run(x.name, func(t *testing.T) {
			syscall.Kill(sharedfsAlive(vol), syscall.SIGKILL)
			sharedfsWaitExit(t, vol)
			x.fail(t)
			if b, err := volShareRawRead(kept); err == nil {
				t.Fatalf("the guest reads %q: it was not left behind, the test shows nothing", b)
			}

			x.look(t)
			sharedfsReattaching.Wait()
			if b, err := volShareRawRead(kept); err != nil || b != "synced" {
				t.Errorf("the guest reads %q, %v", b, err)
			}
			b := make([]byte, 100)
			if n, err := unix.Pread(fd, b, 0); err != nil || string(b[:n]) != "synced" {
				t.Errorf("the guest reads %q, %v from the file it has open", b[:max(n, 0)], err)
			}
			if err := volShareRawWrite(filepath.Join(guest, "after"), "x"); err != nil {
				t.Errorf("the guest writes: %v", err)
			}
		})
	}
}
