package nodefs

import (
	"bufio"
	"bytes"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// TestNodefsSmallFiles measures the small-file workload through one guest
// mount: what each create, stat and read costs, how many FUSE requests it
// makes, and (NODEFS_SMALL_TRACE=1) how long the server spent on each
// request kind. NODEFS_SMALL_ROOT serves that directory (a sharedfs mount)
// instead of a temp dir (a fresh directory in it, or the directory itself
// with NODEFS_SMALL_SHARED=1, so guests on two hosts share it), and
// NODEFS_SMALL_CMD runs a workload in a process of its own with the mount
// in $MNT (and NODEFS_SMALL_CMD2 one beside it on a second guest of the
// same hub). Run it with:
//
//	NODEFS_SMALL=1 go test ./internal/nodefs/ -run TestNodefsSmallFiles -v
func TestNodefsSmallFiles(t *testing.T) {
	if os.Getenv("NODEFS_SMALL") == "" {
		t.Skip("set NODEFS_SMALL=1")
	}
	needFuse(t)
	root := os.Getenv("NODEFS_SMALL_ROOT")
	if root == "" {
		root = t.TempDir()
	} else if os.Getenv("NODEFS_SMALL_SHARED") == "" {
		root = filepath.Join(root, fmt.Sprintf("small-%d", time.Now().UnixNano()))
		if err := os.Mkdir(root, 0o755); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(root) })
	}
	if us, _ := strconv.Atoi(os.Getenv("NODEFS_SMALL_RTT_US")); us > 0 {
		// A transport round trip like a VM's vsock: every message the
		// guest sends reaches the host us later (in order, without holding
		// up the sender), so each request that waits for its reply pays it.
		dialWrap = func(c net.Conn) net.Conn { return newDelayedConn(c, time.Duration(us)*time.Microsecond) }
		t.Cleanup(func() { dialWrap = nil })
	}
	opts := Options{Root: root}
	var trace *opTrace
	if os.Getenv("NODEFS_SMALL_TRACE") != "" {
		trace = &opTrace{}
		opts.Debug = true
		opts.Logger = log.New(trace, "", 0)
	}
	hub := newTestHub()
	g := mountGuest(t, hub, opts)

	const n = 2000
	small := bytes.Repeat([]byte("x"), 100)
	os.Mkdir(g.path("s1"), 0o755)

	counted := func(name string, fn func()) {
		t.Helper()
		before := g.sess.ch.opsSnapshot()
		if trace != nil {
			trace.reset()
		}
		t0 := time.Now()
		fn()
		el := time.Since(t0)
		after := g.sess.ch.opsSnapshot()
		var parts []string
		total := uint64(0)
		for op := range after {
			if d := after[op] - before[op]; d > 0 {
				parts = append(parts, fmt.Sprintf("%s=%.2f", opName(uint32(op)), float64(d)/n))
				total += d
			}
		}
		sort.Strings(parts)
		t.Logf("%-28s %8.0f/s  %6.1f µs each  %.2f requests each: %s", name, n/el.Seconds(),
			float64(el.Microseconds())/n, float64(total)/n, strings.Join(parts, " "))
		if trace != nil {
			t.Logf("    server time: %s", trace.summary())
			if os.Getenv("NODEFS_SMALL_TRACE") == "seq" {
				t.Logf("    first requests:\n%s", strings.Join(trace.seq, "\n"))
			}
		}
	}

	if cmd := os.Getenv("NODEFS_SMALL_CMD"); cmd != "" {
		// The workload in a process of its own, as in a guest: its lines
		// "PHASE <name> <ops>" end a phase, and the requests the phase made
		// are reported per op.
		c := exec.Command("sh", "-c", cmd)
		c.Env = append(os.Environ(), "MNT="+g.mnt)
		out, err := c.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		c.Stderr = os.Stderr
		if err := c.Start(); err != nil {
			t.Fatal(err)
		}
		if cmd2 := os.Getenv("NODEFS_SMALL_CMD2"); cmd2 != "" {
			// A second guest of the same hub (another sandbox on this
			// host) runs this one beside it; its output is logged.
			g2 := mountGuest(t, hub, opts)
			c2 := exec.Command("sh", "-c", cmd2)
			c2.Env = append(os.Environ(), "MNT="+g2.mnt)
			c2.Stderr = os.Stderr
			done2 := make(chan []byte, 1)
			go func() {
				out, err := c2.Output()
				if err != nil {
					t.Errorf("second guest's command: %v", err)
				}
				done2 <- out
			}()
			defer func() { t.Logf("second guest: %s", <-done2) }()
		}
		before := g.sess.ch.opsSnapshot()
		sc := bufio.NewScanner(out)
		for sc.Scan() {
			line := sc.Text()
			f := strings.Fields(line)
			if len(f) < 3 || f[0] != "PHASE" {
				t.Log(line)
				continue
			}
			k, _ := strconv.Atoi(f[2])
			after := g.sess.ch.opsSnapshot()
			var parts []string
			total := uint64(0)
			for op := range after {
				if d := after[op] - before[op]; d > 0 {
					parts = append(parts, fmt.Sprintf("%s=%.2f", opName(uint32(op)), float64(d)/float64(max(k, 1))))
					total += d
				}
			}
			sort.Strings(parts)
			t.Logf("%-34s %.2f requests each: %s", strings.Join(f[3:], " "), float64(total)/float64(max(k, 1)), strings.Join(parts, " "))
			before = after
		}
		if err := c.Wait(); err != nil {
			t.Fatal(err)
		}
		return
	}

	counted("statfs", func() {
		var st unix.Statfs_t
		for i := 0; i < n; i++ {
			if err := unix.Statfs(g.mnt, &st); err != nil {
				t.Fatal(err)
			}
		}
	})
	counted("statfs (16 threads)", func() {
		var wg sync.WaitGroup
		for k := 0; k < 16; k++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				var st unix.Statfs_t
				for i := 0; i < n/16; i++ {
					unix.Statfs(g.mnt, &st)
				}
			}()
		}
		wg.Wait()
	})
	counted("create 100 B (1 writer)", func() {
		for i := 0; i < n; i++ {
			if err := writeFile(g.path(fmt.Sprintf("s1/f%d", i)), small, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	})
	counted("stat (names cached)", func() {
		var st unix.Stat_t
		for i := 0; i < n; i++ {
			if err := unix.Stat(g.path(fmt.Sprintf("s1/f%d", i)), &st); err != nil {
				t.Fatal(err)
			}
		}
	})
	counted("stat missing", func() {
		var st unix.Stat_t
		for i := 0; i < n; i++ {
			unix.Stat(g.path(fmt.Sprintf("s1/nope%d", i%10)), &st)
		}
	})
	counted("open+read+close", func() {
		for i := 0; i < n; i++ {
			if _, err := readFile(g.path(fmt.Sprintf("s1/f%d", i))); err != nil {
				t.Fatal(err)
			}
		}
	})
	counted("create 100 B (16 writers)", func() {
		var wg sync.WaitGroup
		for k := 0; k < 16; k++ {
			os.Mkdir(g.path(fmt.Sprintf("d%d", k)), 0o755)
			wg.Add(1)
			go func(k int) {
				defer wg.Done()
				for i := 0; i < n/16; i++ {
					writeFile(g.path(fmt.Sprintf("d%d/f%d", k, i)), small, 0o644)
				}
			}(k)
		}
		wg.Wait()
	})
	counted("unlink", func() {
		for i := 0; i < n; i++ {
			if err := unix.Unlink(g.path(fmt.Sprintf("s1/f%d", i))); err != nil {
				t.Fatal(err)
			}
		}
	})
}

// dialWrap, if set, wraps the guest end of every test connection.
var dialWrap func(net.Conn) net.Conn

// delayedConn delivers each write d after it was made, in order.
type delayedConn struct {
	net.Conn
	d    time.Duration
	q    chan delayedWrite
	once sync.Once
}

type delayedWrite struct {
	due time.Time
	b   []byte
}

func newDelayedConn(c net.Conn, d time.Duration) *delayedConn {
	dc := &delayedConn{Conn: c, d: d, q: make(chan delayedWrite, 4096)}
	go func() {
		for w := range dc.q {
			for time.Now().Before(w.due) {
				// spin: sleep's granularity is coarser than d
			}
			if _, err := dc.Conn.Write(w.b); err != nil {
				return
			}
		}
	}()
	return dc
}

func (c *delayedConn) Write(b []byte) (n int, err error) {
	defer func() {
		if recover() != nil { // written after Close
			n, err = 0, net.ErrClosed
		}
	}()
	c.q <- delayedWrite{time.Now().Add(c.d), append([]byte(nil), b...)}
	return len(b), nil
}

// Close shuts the socket down first: its fd may be blocking, and a read
// blocked on it would hold up the close.
func (c *delayedConn) Close() error {
	c.once.Do(func() {
		close(c.q)
		if sc, ok := c.Conn.(syscall.Conn); ok {
			if raw, err := sc.SyscallConn(); err == nil {
				raw.Control(func(fd uintptr) { unix.Shutdown(int(fd), unix.SHUT_RDWR) })
			}
		}
	})
	return c.Conn.Close()
}

func (c *channel) opsSnapshot() [64]uint64 {
	var out [64]uint64
	for i := range c.ops {
		out[i] = c.ops[i].Load()
	}
	return out
}

var fuseOpNames = map[uint32]string{1: "LOOKUP", 2: "FORGET", 3: "GETATTR", 4: "SETATTR", 14: "OPEN", 15: "READ",
	16: "WRITE", 17: "STATFS", 18: "RELEASE", 22: "GETXATTR", 25: "FLUSH", 27: "OPENDIR", 28: "READDIR",
	29: "RELEASEDIR", 35: "CREATE", 10: "UNLINK", 42: "BATCH_FORGET", 44: "READDIRPLUS", 9: "MKDIR"}

func opName(op uint32) string {
	if s, ok := fuseOpNames[op]; ok {
		return s
	}
	return strconv.Itoa(int(op))
}

// opTrace turns go-fuse's debug lines ("rx 12: CREATE ...", "tx 12: OK")
// into server time per request kind.
type opTrace struct {
	mu    sync.Mutex
	start map[string]rxAt
	dur   map[string][]time.Duration
	seq   []string // the first lines after a reset
}

type rxAt struct {
	op string
	at time.Time
}

var rxtx = regexp.MustCompile(`^(rx|tx) (\d+): +(\S+)`)

func (o *opTrace) reset() {
	o.mu.Lock()
	o.start, o.dur = map[string]rxAt{}, map[string][]time.Duration{}
	o.seq = nil
	o.mu.Unlock()
}

func (o *opTrace) Write(p []byte) (int, error) {
	now := time.Now()
	sc := bufio.NewScanner(bytes.NewReader(p))
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.start == nil {
		o.start, o.dur = map[string]rxAt{}, map[string][]time.Duration{}
	}
	for sc.Scan() {
		m := rxtx.FindStringSubmatch(sc.Text())
		if m == nil {
			continue
		}
		if len(o.seq) < 40 {
			o.seq = append(o.seq, sc.Text())
		}
		if m[1] == "rx" {
			o.start[m[2]] = rxAt{m[3], now}
		} else if r, ok := o.start[m[2]]; ok {
			delete(o.start, m[2])
			o.dur[r.op] = append(o.dur[r.op], now.Sub(r.at))
		}
	}
	return len(p), nil
}

func (o *opTrace) summary() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	var parts []string
	for op, d := range o.dur {
		parts = append(parts, fmt.Sprintf("%s p50 %v", op, percentile(d, 50).Round(time.Microsecond/10)))
	}
	sort.Strings(parts)
	return strings.Join(parts, ", ")
}
