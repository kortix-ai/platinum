package nodefs

import (
	"bufio"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The handover of a shared volume between two real clients of it: the hub
// serves a guest from client A's mount, client B mounts the same volume,
// the hub's sessions are rerooted onto B, and A gets SIGTERM, as the host
// agent does when the client binary is replaced (cmd/host-agent
// sharedfs_handover.go). It needs the sharedfs binary (hosts/sharedfs,
// cmd/sharedfs) built for this host:
//
//	NODEFS_SHAREDFS_BIN=/path/to/sharedfs go test ./internal/nodefs -run Sharedfs
func TestRerootOntoANewSharedfsClient(t *testing.T) {
	start := sharedfsRig(t)
	a := start("a")
	hub := newTestHub()
	g := mountGuest(t, hub, Options{Root: a.mnt})
	load := startHandoverLoad(t, g)
	// A directory listing in progress across the move.
	if err := os.Mkdir(g.path("d"), 0o755); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 300; i++ {
		if err := writeFile(g.path(fmt.Sprintf("d/e%03d", i)), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	dirf, err := os.Open(g.path("d"))
	if err != nil {
		t.Fatal(err)
	}
	defer dirf.Close()
	first, err := dirf.Readdirnames(10)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)

	b := start("b")
	t0 := time.Now()
	st, err := hub.Reroot(a.mnt, b.mnt, 10*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("reroot in %v: %+v", time.Since(t0).Round(time.Microsecond), st)
	if st.Sessions != 1 || st.Kept != 0 || st.Lingering != 0 {
		t.Errorf("reroot %+v, want 1 session, nothing kept or lingering", st)
	}

	// The old client retires by itself: nothing holds its mount.
	a.cmd.Process.Signal(syscall.SIGTERM)
	t1 := time.Now()
	select {
	case err := <-a.exited:
		t.Logf("the old client exited %v after SIGTERM (%v)", time.Since(t1).Round(time.Millisecond), err)
		if err != nil {
			t.Errorf("the old client exited with %v", err)
		}
	case <-time.After(60 * time.Second):
		t.Fatal("the old client did not exit within 60 s of SIGTERM")
	}
	if fuseMounted(a.mnt) {
		t.Error("the old client's mount is still there after it exited")
	}

	rest, err := dirf.Readdirnames(-1)
	if err != nil {
		t.Errorf("readdir across the reroot: %v", err)
	}
	seen := map[string]int{}
	for _, n := range append(first, rest...) {
		seen[n]++
	}
	for i := 0; i < 300; i++ {
		if n := seen[fmt.Sprintf("e%03d", i)]; n != 1 {
			t.Errorf("e%03d listed %d times by the listing that crossed the reroot", i, n)
		}
	}

	time.Sleep(2 * time.Second)
	// What the guest wrote, through the new client, and through a third one
	// that started after: all of it reached metad.
	load.finish(t, func(p string) string { return filepath.Join(b.mnt, p) })
	c := start("c")
	time.Sleep(time.Second)
	load.verify(t, func(p string) string { return filepath.Join(c.mnt, p) })
}

// sharedfsClient is one client of the rig's volume, mounted at mnt.
type sharedfsClient struct {
	cmd    *exec.Cmd
	mnt    string
	exited chan error
}

// sharedfsRig starts a metad (in memory) and returns a function that
// starts a client of its volume v1 under a name and waits until it is
// mounted. It skips the test without NODEFS_SHAREDFS_BIN.
func sharedfsRig(t *testing.T) func(name string) *sharedfsClient {
	t.Helper()
	bin := os.Getenv("NODEFS_SHAREDFS_BIN")
	if bin == "" {
		t.Skip("NODEFS_SHAREDFS_BIN is not set")
	}
	needFuse(t)
	dir := t.TempDir()
	ops, chunks := freeAddr(t), freeAddr(t)
	metad := exec.Command(bin, "metad", "-kv", "mem", "-listen", ops, "-http", chunks,
		"-chunks", filepath.Join(dir, "chunks"), "-fsync=false", "-allow", "any")
	metad.Stdout, metad.Stderr = logFile(t, dir, "metad.log"), logFile(t, dir, "metad.log")
	if err := metad.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { metad.Process.Kill(); metad.Wait() })
	waitDial(t, ops)
	var names []string
	t.Cleanup(func() {
		if t.Failed() {
			for _, n := range names {
				b, _ := os.ReadFile(filepath.Join(dir, n+".log"))
				t.Logf("--- client %s:\n%s", n, tail(string(b), 40))
			}
		}
	})
	return func(name string) *sharedfsClient {
		names = append(names, name)
		mnt := filepath.Join(dir, name, "mnt")
		if err := os.MkdirAll(mnt, 0o755); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(bin, "mount", "-metad", ops, "-http", chunks, "-vol", "v1",
			"-cache", filepath.Join(dir, name, "cache"), "-id", "host/v1/"+name, mnt)
		cmd.Stdout, cmd.Stderr = logFile(t, dir, name+".log"), logFile(t, dir, name+".log")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		c := &sharedfsClient{cmd: cmd, mnt: mnt, exited: make(chan error, 1)}
		go func() { c.exited <- cmd.Wait() }()
		t.Cleanup(func() {
			cmd.Process.Kill()
			syscall.Unmount(mnt, syscall.MNT_DETACH)
		})
		deadline := time.Now().Add(30 * time.Second)
		for !fuseMounted(mnt) {
			if time.Now().After(deadline) {
				b, _ := os.ReadFile(filepath.Join(dir, name+".log"))
				t.Fatalf("client %s did not mount:\n%s", name, b)
			}
			time.Sleep(50 * time.Millisecond)
		}
		return c
	}
}

func freeAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

func waitDial(t *testing.T, addr string) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		c, err := net.Dial("tcp", addr)
		if err == nil {
			c.Close()
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("nothing listens on %s: %v", addr, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func logFile(t *testing.T, dir, name string) *os.File {
	t.Helper()
	f, err := os.OpenFile(filepath.Join(dir, name), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}

// fuseMounted: a FUSE file system is mounted at path (mountinfo).
func fuseMounted(path string) bool {
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		fields := strings.Fields(sc.Text())
		if len(fields) < 5 || fields[4] != path {
			continue
		}
		for i, x := range fields {
			if x == "-" && i+1 < len(fields) && strings.HasPrefix(fields[i+1], "fuse") {
				return true
			}
		}
	}
	return false
}

func tail(s string, n int) string {
	lines := strings.Split(s, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}
