package nodefs

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/internal/nodefsrelay"
	"golang.org/x/sys/unix"
)

// TestNodefsGuestCPU is TestNodefsTail with each guest modelled closer to
// a 1-vCPU microVM: its relay is a process of its own running with
// GOMAXPROCS=1 (invm-agent on one vCPU), and its workload is another
// single-threaded process, both pinned to one CPU of their own. The
// server stays in this process. Run it with:
//
//	NODEFS_BENCH=1 go test ./internal/nodefs/ -run TestNodefsGuestCPU -v
//
// NODEFS_GUEST_PROCS sets the relay's GOMAXPROCS (default 1).
func TestNodefsGuestCPU(t *testing.T) {
	if os.Getenv("NODEFS_BENCH") == "" {
		t.Skip("set NODEFS_BENCH=1")
	}
	needFuse(t)
	if _, err := exec.LookPath("taskset"); err != nil {
		t.Skip("needs taskset")
	}
	if runtime.NumCPU() < 2 {
		t.Skip("needs 2 CPUs")
	}
	root := t.TempDir()
	hub := newTestHub()
	procs := os.Getenv("NODEFS_GUEST_PROCS")
	if procs == "" {
		procs = "1"
	}
	a := spawnGuest(t, hub, root, "0", procs)
	b := spawnGuest(t, hub, root, "1", procs)

	os.WriteFile(filepath.Join(root, "hot"), []byte("x"), 0o644)
	os.Mkdir(filepath.Join(root, "d300"), 0o755)
	for i := 0; i < 300; i++ {
		os.WriteFile(filepath.Join(root, "d300", fmt.Sprintf("entry-%05d", i)), nil, 0o644)
	}
	os.Mkdir(filepath.Join(root, "w"), 0o755)
	os.Mkdir(filepath.Join(root, "rtt"), 0o755)

	report(t, "B stat hit", runWork(t, b, "stat", 3000))
	report(t, "B stat miss", runWork(t, b, "statmiss", 3000))
	report(t, "A create+write+rename", runWork(t, a, "create", 2000))
	report(t, "B open+read 1 B", runWork(t, b, "openread", 3000))
	report(t, "B listdir 300 entries", runWork(t, b, "listdir", 300))
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		runWork(t, b, "pong", 1000)
	}()
	report(t, "ping-pong A->B->A RTT", runWork(t, a, "ping", 1000))
	wg.Wait()
}

type procGuest struct {
	mnt string
	cpu string
}

// spawnGuest starts a relay process pinned to cpu and waits for its mount.
func spawnGuest(t *testing.T, hub *Hub, root, cpu, procs string) *procGuest {
	t.Helper()
	n := guestSeq.Add(1)
	peer := fmt.Sprintf("/jail/p%d/vsock.sock_18050", n)
	att := Attachment{ID: fmt.Sprintf("patt-%d", n), Options: Options{Root: root}}
	grants.Store(peer, []Attachment{att})
	t.Cleanup(func() { grants.Delete(peer) })
	sock := filepath.Join(t.TempDir(), "vsock.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	go hub.Serve(ln, peer)
	t.Cleanup(func() { ln.Close(); hub.ClosePeer(peer, 5*time.Second) })
	mnt, err := os.MkdirTemp("", "nodefs-pmnt-")
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("taskset", "-c", cpu, os.Args[0], "-test.run=^TestNodefsChildRole$", "-test.v")
	cmd.Env = append(os.Environ(), "NODEFS_ROLE=relay", "NODEFS_SOCK="+sock, "NODEFS_MNT="+mnt,
		"NODEFS_ATT="+att.ID, "GOMAXPROCS="+procs)
	stdin, _ := cmd.StdinPipe()
	out, _ := cmd.StdoutPipe()
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		stdin.Close() // the relay closes and exits
		done := make(chan struct{})
		go func() { cmd.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			cmd.Process.Kill()
			unix.Unmount(mnt, unix.MNT_DETACH)
		}
		os.Remove(mnt)
	})
	sc := bufio.NewScanner(out)
	for sc.Scan() {
		if strings.TrimSpace(sc.Text()) == "ready" {
			go io.Copy(io.Discard, out)
			return &procGuest{mnt: mnt, cpu: cpu}
		}
	}
	t.Fatalf("relay process did not come up")
	return nil
}

// runWork runs one workload process pinned to g's CPU and returns its
// latencies.
func runWork(t *testing.T, g *procGuest, work string, n int) []time.Duration {
	t.Helper()
	cmd := exec.Command("taskset", "-c", g.cpu, os.Args[0], "-test.run=^TestNodefsChildRole$")
	cmd.Env = append(os.Environ(), "NODEFS_ROLE=work", "NODEFS_WORK="+work, "NODEFS_MNT="+g.mnt,
		"NODEFS_N="+strconv.Itoa(n), "GOMAXPROCS=1")
	cmd.Stderr = os.Stderr
	b, err := cmd.Output()
	if err != nil {
		t.Fatalf("%s: %v", work, err)
	}
	var d []time.Duration
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, "lat "); ok {
			ns, _ := strconv.ParseInt(v, 10, 64)
			d = append(d, time.Duration(ns))
		}
	}
	if len(d) != n {
		t.Fatalf("%s: %d results, want %d:\n%s", work, len(d), n, b)
	}
	return d
}

// TestNodefsChildRole is the body of the processes TestNodefsGuestCPU
// starts; it does nothing on its own.
func TestNodefsChildRole(t *testing.T) {
	switch os.Getenv("NODEFS_ROLE") {
	case "relay":
		childRelay(t)
	case "work":
		childWork(t)
	default:
		t.Skip("a child process of TestNodefsGuestCPU")
	}
}

func childRelay(t *testing.T) {
	sock := os.Getenv("NODEFS_SOCK")
	r, err := nodefsrelay.Mount(nodefsrelay.Options{
		Target: os.Getenv("NODEFS_MNT"), Attachment: os.Getenv("NODEFS_ATT"),
		Dial: func(ctx context.Context) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", sock)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	// The first access waits for INIT.
	var st unix.Stat_t
	if err := unix.Stat(os.Getenv("NODEFS_MNT"), &st); err != nil {
		t.Fatal(err)
	}
	switch os.Getenv("NODEFS_GUEST_CHURN") {
	case "":
	case "burst":
		go agentBursts()
	default:
		go agentLoad()
	}
	var m0 runtime.MemStats
	runtime.ReadMemStats(&m0)
	fmt.Println("ready")
	io.Copy(io.Discard, os.Stdin)
	var m1 runtime.MemStats
	runtime.ReadMemStats(&m1)
	fmt.Fprintf(os.Stderr, "relay %s: %d GCs, %.1f MiB allocated, %d mallocs, GC CPU %.1f%%\n",
		os.Getenv("NODEFS_ATT"), m1.NumGC-m0.NumGC, float64(m1.TotalAlloc-m0.TotalAlloc)/(1<<20),
		m1.Mallocs-m0.Mallocs, m1.GCCPUFraction*100)
	r.Close()
}

// agentBursts stands in for invm-agent doing short bursts of Go work (a
// process's output to encode and ship, a status report): 3 ms of CPU every
// 30 ms, about 10% of the vCPU, too short for the scheduler to preempt.
func agentBursts() {
	x := 0
	for {
		t0 := time.Now()
		for time.Since(t0) < 3*time.Millisecond {
			for i := 0; i < 1000; i++ {
				x += i * x
			}
		}
		_ = x
		time.Sleep(27 * time.Millisecond)
	}
}

// agentLoad stands in for the rest of invm-agent: a live heap of pointers
// (what a GC cycle has to mark) and a steady allocation rate.
func agentLoad() {
	type obj struct {
		next *obj
		//lint:ignore U1000 sizes each object; the load needs bigger allocations, not the bytes
		pad [6]uintptr
	}
	live := make([]*obj, 1<<19) // ~32 MiB of small objects
	for i := range live {
		live[i] = &obj{}
	}
	var sink []byte
	for i := 0; ; i++ {
		for j := 0; j < 64; j++ {
			sink = make([]byte, 16<<10)
		}
		live[i%len(live)] = &obj{next: live[(i*7)%len(live)]}
		_ = sink
		time.Sleep(time.Millisecond)
	}
}

func childWork(t *testing.T) {
	runtime.LockOSThread()
	mnt := os.Getenv("NODEFS_MNT")
	n, _ := strconv.Atoi(os.Getenv("NODEFS_N"))
	p := func(s string) string { return filepath.Join(mnt, s) }
	exists := func(s string) bool { return unix.Access(s, unix.F_OK) == nil }
	poll := func(s string) {
		for !exists(s) {
			unix.Nanosleep(&unix.Timespec{Nsec: 200_000}, nil)
		}
	}
	buf := make([]byte, 32<<10)
	listdir := func(s string) int {
		fd, err := unix.Open(s, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Close(fd)
		names := 0
		for {
			k, err := unix.Getdents(fd, buf)
			if err != nil {
				t.Fatal(err)
			}
			if k == 0 {
				return names
			}
			for off := 0; off < k; {
				off += int(buf[off+16]) | int(buf[off+17])<<8
				names++
			}
		}
	}
	small := []byte(strings.Repeat("y", 100))
	var op func(i int)
	switch w := os.Getenv("NODEFS_WORK"); w {
	case "stat":
		op = func(int) {
			var st unix.Stat_t
			if err := unix.Stat(p("hot"), &st); err != nil {
				t.Fatal(err)
			}
		}
	case "statmiss":
		op = func(int) {
			var st unix.Stat_t
			unix.Stat(p("nope"), &st)
		}
	case "create":
		op = func(i int) {
			tmp := p(fmt.Sprintf("w/.t%d", i))
			if err := writeFile(tmp, small, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := unix.Rename(tmp, p(fmt.Sprintf("w/f%d", i))); err != nil {
				t.Fatal(err)
			}
		}
	case "openread":
		op = func(int) {
			if got, err := readFile(p("hot")); err != nil || string(got) != "x" {
				t.Fatalf("read %q, %v", got, err)
			}
		}
	case "listdir":
		op = func(int) {
			if k := listdir(p("d300")); k != 302 {
				t.Fatalf("listed %d", k)
			}
		}
	case "ping":
		op = func(i int) {
			if err := writeFile(p(fmt.Sprintf("rtt/ping-%d", i)), nil, 0o644); err != nil {
				t.Fatal(err)
			}
			poll(p(fmt.Sprintf("rtt/pong-%d", i)))
		}
	case "pong":
		op = func(i int) {
			poll(p(fmt.Sprintf("rtt/ping-%d", i)))
			if err := writeFile(p(fmt.Sprintf("rtt/pong-%d", i)), nil, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	default:
		t.Fatalf("unknown work %q", w)
	}
	w := bufio.NewWriter(os.Stdout)
	for i := 0; i < n; i++ {
		t0 := time.Now()
		op(i)
		fmt.Fprintf(w, "lat %d\n", time.Since(t0).Nanoseconds())
	}
	w.Flush()
}
