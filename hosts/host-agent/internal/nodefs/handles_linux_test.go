package nodefs

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
	"golang.org/x/sys/unix"
)

// hostFdsUnder lists what this process's fds point at below root (root
// itself included unless exceptRoot).
func hostFdsUnder(t testing.TB, root string, exceptRoot bool) []string {
	t.Helper()
	ents, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, e := range ents {
		target, err := os.Readlink(filepath.Join("/proc/self/fd", e.Name()))
		if err != nil {
			continue // closed meanwhile (ReadDir's own fd)
		}
		if target == root && exceptRoot {
			continue
		}
		if target == root || strings.HasPrefix(target, root+"/") {
			out = append(out, e.Name()+" -> "+target)
		}
	}
	return out
}

// holdHandles has guest g hold a directory open halfway through a listing
// and a file open, and checks the host holds fds for both. It returns the
// guest's two fds.
func holdHandles(t *testing.T, g *guest, root string) (dirFd, fileFd int) {
	t.Helper()
	if err := os.Mkdir(filepath.Join(root, "rtt"), 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 300; i++ {
		os.WriteFile(filepath.Join(root, "rtt", fmt.Sprintf("f%04d", i)), nil, 0o644)
	}
	dirFd = mustOpen(t, g.path("rtt"), unix.O_RDONLY|unix.O_DIRECTORY)
	buf := make([]byte, 512)
	if n, err := unix.Getdents(dirFd, buf); err != nil || n == 0 {
		t.Fatalf("getdents: %d, %v", n, err)
	}
	fileFd = mustOpen(t, g.path("rtt/f0001"), unix.O_RDWR)
	waitFor(t, "the host to hold the dir and the file", 5*time.Second, func() bool {
		var dir, file bool
		for _, f := range hostFdsUnder(t, root, true) {
			dir = dir || strings.HasSuffix(f, "/rtt")
			file = file || strings.HasSuffix(f, "/rtt/f0001")
		}
		return dir && file
	})
	return dirFd, fileFd
}

// A session that ends, however it ends, leaves no host fd under its root:
// not its open files, not its open directories (whose RELEASEDIR a guest
// that went away never sends), not the root itself. Otherwise the replica
// mounted there stays busy and can never close.
func TestAnEndedSessionHoldsNoFdUnderItsRoot(t *testing.T) {
	needFuse(t)
	for _, tc := range []struct {
		name string
		end  func(hub *Hub, g *guest, root string)
	}{
		{"CloseAttachment", func(hub *Hub, g *guest, root string) {
			hub.CloseAttachment(g.peer, g.sess.attachID, 5*time.Second)
		}},
		{"ClosePeer", func(hub *Hub, g *guest, root string) { hub.ClosePeer(g.peer, 5*time.Second) }},
		{"CloseRoot", func(hub *Hub, g *guest, root string) { hub.CloseRoot(root, 5*time.Second) }},
		{"guest gone past DormantTTL", func(hub *Hub, g *guest, root string) {
			g.link.down.Store(true)
			g.link.kill(true)
			select {
			case <-g.sess.Done():
			case <-time.After(10 * time.Second):
				t.Fatal("session did not expire")
			}
			// Back up: the relay is refused and aborts, so the guest's
			// closes below do not wait out its reconnect window.
			g.link.down.Store(false)
		}},
		{"guest said bye", func(hub *Hub, g *guest, root string) {
			g.relay.Close()
			select {
			case <-g.sess.Done():
			case <-time.After(10 * time.Second):
				t.Fatal("session did not end")
			}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			hub := newTestHub(Config{Linger: 20 * time.Millisecond, DormantTTL: 50 * time.Millisecond})
			g := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: time.Minute})
			dfd, ffd := holdHandles(t, g, root)
			defer unix.Close(dfd)
			defer unix.Close(ffd)
			tc.end(hub, g, root)
			if fds := hostFdsUnder(t, root, false); len(fds) > 0 {
				t.Fatalf("host still holds fds under the root after the session ended: %v", fds)
			}
			if hub.Sessions() != 0 {
				t.Fatalf("hub still has %d sessions", hub.Sessions())
			}
		})
	}
}

// A dormant session holds no fd for its open files and directories, and a
// directory listing the guest was halfway through carries on after the
// resume from where it was: every entry once.
func TestADormantSessionReleasesAndResumesItsDirectories(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub(Config{Linger: 20 * time.Millisecond})
	g := mountGuestWith(t, hub, Options{Root: root}, nodefsrelay.Options{ReconnectWindow: 20 * time.Second})
	dfd, ffd := holdHandles(t, g, root)
	defer unix.Close(dfd)
	defer unix.Close(ffd)

	// What the guest has listed so far (holdHandles read one batch).
	unix.Seek(dfd, 0, unix.SEEK_SET)
	seen := map[string]int{}
	buf := make([]byte, 512)
	readSome := func() int {
		n, err := unix.Getdents(dfd, buf)
		if err != nil {
			t.Fatalf("getdents: %v", err)
		}
		for off := 0; off < n; {
			reclen := int(buf[off+16]) | int(buf[off+17])<<8
			name := buf[off+19 : off+reclen]
			if i := strings.IndexByte(string(name), 0); i >= 0 {
				name = name[:i]
			}
			seen[string(name)]++
			off += reclen
		}
		return n
	}
	readSome()

	g.link.down.Store(true)
	g.link.kill(false)
	waitFor(t, "dormancy", 5*time.Second, g.sess.Dormant)
	if fds := hostFdsUnder(t, root, true); len(fds) > 0 {
		t.Fatalf("dormant session still holds fds under the root: %v", fds)
	}
	g.link.down.Store(false)

	for readSome() > 0 {
	}
	var missing, twice []string
	for i := 0; i < 300; i++ {
		name := fmt.Sprintf("f%04d", i)
		switch seen[name] {
		case 0:
			missing = append(missing, name)
		case 1:
		default:
			twice = append(twice, name)
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 || len(twice) > 0 {
		t.Fatalf("listing across dormancy: missing %v, listed twice %v", missing, twice)
	}
}
