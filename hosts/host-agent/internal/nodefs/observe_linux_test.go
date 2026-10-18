package nodefs

import (
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"
)

// recorder is an Observer that keeps what it heard.
type recorder struct {
	mu      sync.Mutex
	changed []string
	closed  []string
	roots   map[string]bool
}

func (r *recorder) Changed(root, p string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.changed = append(r.changed, p)
	r.roots[root] = true
}

func (r *recorder) Closed(root, p string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closed = append(r.closed, p)
	r.roots[root] = true
}

func (r *recorder) has(list func(*recorder) []string, p string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, x := range list(r) {
		if x == p {
			return true
		}
	}
	return false
}

func waitObs(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

// The observer hears every change a guest makes (a write, a create, a
// rename's two names, a remove, a folder made), with root-relative paths,
// and the close of a handle that wrote; while a guest holds a file open for
// writing the hub says so, across sessions, and not after the close.
func TestObserverHearsGuestChangesAndWritersOpen(t *testing.T) {
	needFuse(t)
	root := t.TempDir()
	hub := newTestHub()
	rec := &recorder{roots: map[string]bool{}}
	hub.SetObserver(rec)
	a := mountGuest(t, hub, Options{Root: root})
	if err := os.Mkdir(a.path("sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	waitObs(t, "mkdir sub", func() bool { return rec.has(func(r *recorder) []string { return r.changed }, "sub") })
	b := mountGuest(t, hub, Options{Root: root, Subdir: "sub"})

	// A guest writing through b (rooted at sub) is reported under the root.
	fd, err := syscall.Open(b.path("f.t"), syscall.O_CREAT|syscall.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := syscall.Write(fd, []byte("hello")); err != nil {
		t.Fatal(err)
	}
	waitObs(t, "write", func() bool { return rec.has(func(r *recorder) []string { return r.changed }, "sub/f.t") })
	var st syscall.Stat_t
	if err := syscall.Stat(filepath.Join(root, "sub", "f.t"), &st); err != nil {
		t.Fatal(err)
	}
	if !hub.Writing(uint64(st.Dev), st.Ino) {
		t.Fatal("the hub does not see the open writer")
	}
	// A reader through a is not a writer.
	rfd, err := syscall.Open(a.path("sub/f.t"), syscall.O_RDONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	syscall.Close(fd)
	waitObs(t, "close", func() bool { return rec.has(func(r *recorder) []string { return r.closed }, "sub/f.t") })
	waitObs(t, "writer gone", func() bool { return !hub.Writing(uint64(st.Dev), st.Ino) })
	syscall.Close(rfd)
	time.Sleep(50 * time.Millisecond)
	rec.mu.Lock()
	closes := append([]string(nil), rec.closed...)
	rec.mu.Unlock()
	if len(closes) != 1 {
		t.Fatalf("closes %v (a reader's close is not one)", closes)
	}

	// A rename reports both names; a remove its name.
	if err := os.Rename(b.path("f.t"), b.path("f")); err != nil {
		t.Fatal(err)
	}
	waitObs(t, "rename", func() bool {
		return rec.has(func(r *recorder) []string { return r.changed }, "sub/f") &&
			rec.has(func(r *recorder) []string { return r.changed }, "sub/f.t")
	})
	rec.mu.Lock()
	n := len(rec.changed)
	rec.mu.Unlock()
	if err := os.Remove(a.path("sub/f")); err != nil {
		t.Fatal(err)
	}
	waitObs(t, "remove", func() bool {
		rec.mu.Lock()
		defer rec.mu.Unlock()
		for _, p := range rec.changed[n:] {
			if p == "sub/f" {
				return true
			}
		}
		return false
	})
	if len(rec.roots) != 1 || !rec.roots[filepath.Clean(root)] {
		t.Fatalf("roots %v", rec.roots)
	}

	// No observer: nothing is called (and nothing breaks).
	hub.SetObserver(nil)
	if err := os.WriteFile(a.path("g"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if rec.has(func(r *recorder) []string { return r.changed }, "g") {
		t.Fatal("heard after SetObserver(nil)")
	}
}
