//go:build linux

package metad

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// Two real metad processes paired with each other on one S3, a stream of
// chunk writes from clients of both, and kill -9 (peerdown.go).
//
// Run with SFS_PAIR_PROC=1. The metads are a build of ../../cmd/sharedfs,
// or SFS_PAIR_BIN (an older build, to measure what this change fixes). S3
// is the in-process fake, or a real one: SFS_PAIR_S3 (endpoint),
// SFS_PAIR_S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY (a MinIO, as CI runs).
// SFS_PAIR_DOWN: how long the peer stays down (default 15s).
//
// The writers act as the client does (client2 store.retry): their own
// metad first, then the other; a round where none takes the PUT is tried
// again after a backoff (50 ms doubling to 1 s), and a write fails once no
// metad has taken it for 60 s; one attempt waits at most 15 s.

type procS3 struct{ endpoint, bucket, prefix, access, secret string }

type procNode struct {
	cmd            *exec.Cmd
	ops, http, dir string
	peer           string
	log            *os.File
	t              *testing.T
	bin            string
	s3             procS3
	alone          bool   // no -peer (the read-back node)
	durability     string // -durability
	exited         chan struct{}
}

func procBin(t *testing.T) string {
	if b := os.Getenv("SFS_PAIR_BIN"); b != "" {
		return b
	}
	out := filepath.Join(t.TempDir(), "sharedfs")
	cmd := exec.Command("go", "build", "-o", out, "../../cmd/sharedfs")
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("build: %v", err)
	}
	return out
}

func procS3Of(t *testing.T) procS3 {
	if ep := os.Getenv("SFS_PAIR_S3"); ep != "" {
		return procS3{ep, os.Getenv("SFS_PAIR_S3_BUCKET"), fmt.Sprintf("pairproc-%d/", time.Now().UnixNano()),
			os.Getenv("S3_ACCESS_KEY"), os.Getenv("S3_SECRET_KEY")}
	}
	_, u := newFakeS3(t)
	return procS3{u, "bkt", "t/", "AK", "SK"}
}

func freeAddr(t *testing.T) string {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().String()
}

func (n *procNode) start() {
	t := n.t
	args := []string{"metad", "-kv", "mem", "-listen", n.ops, "-http", n.http, "-chunks", n.dir,
		"-durability", n.durability, "-s3-endpoint", n.s3.endpoint, "-s3-region", "fr-par", "-s3-bucket", n.s3.bucket, "-s3-prefix", n.s3.prefix}
	if !n.alone {
		args = append(args, "-peer", "http://"+n.peer)
	}
	n.cmd = exec.Command(n.bin, args...)
	n.cmd.Env = append(os.Environ(), "S3_ACCESS_KEY="+n.s3.access, "S3_SECRET_KEY="+n.s3.secret)
	n.cmd.Stdout, n.cmd.Stderr = n.log, n.log
	// a test killed before its cleanup takes its metads with it
	n.cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	if err := n.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	n.exited = make(chan struct{})
	go func(c *exec.Cmd, ch chan struct{}) { c.Wait(); close(ch) }(n.cmd, n.exited)
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if r, err := http.Get("http://" + n.http + "/stats"); err == nil {
			r.Body.Close()
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("metad %s did not start (log %s)", n.http, n.log.Name())
}

func (n *procNode) kill() {
	n.cmd.Process.Signal(syscall.SIGKILL)
	<-n.exited
}

func (n *procNode) stats() map[string]any {
	r, err := http.Get("http://" + n.http + "/stats")
	if err != nil {
		return nil
	}
	defer r.Body.Close()
	var m map[string]any
	json.NewDecoder(r.Body).Decode(&m)
	c, _ := m["chunks"].(map[string]any)
	return c
}

func newProcPair(t *testing.T, durability string) ([2]*procNode, procS3, string) {
	bin, s3 := procBin(t), procS3Of(t)
	dir := t.TempDir()
	var ns [2]*procNode
	for i := range ns {
		lf, _ := os.Create(filepath.Join(dir, fmt.Sprintf("metad%d.log", i)))
		ns[i] = &procNode{ops: freeAddr(t), http: freeAddr(t), dir: filepath.Join(dir, fmt.Sprint(i)), log: lf, t: t, bin: bin, s3: s3, durability: durability}
	}
	ns[0].peer, ns[1].peer = ns[1].http, ns[0].http
	for _, n := range ns {
		n.start()
	}
	t.Cleanup(func() {
		for _, n := range ns {
			if n.cmd.ProcessState == nil {
				n.cmd.Process.Signal(syscall.SIGKILL)
				<-n.exited
			}
			n.log.Close()
		}
		if t.Failed() {
			for _, n := range ns {
				b, _ := os.ReadFile(n.log.Name())
				lines := strings.Split(string(b), "\n")
				t.Logf("---- %s (last lines)\n%s", n.http, strings.Join(lines[max(0, len(lines)-30):], "\n"))
			}
		}
	})
	return ns, s3, bin
}

type procWrite struct {
	sha        string
	start, end time.Time
	ok         bool
	err        string
	tries      int
}

type procWriters struct {
	mu     sync.Mutex
	writes []*procWrite
	stop   chan struct{}
	wg     sync.WaitGroup
	hc     *http.Client
}

// write PUTs one chunk the way the client does.
func (w *procWriters) write(bases []string, raw []byte) *procWrite {
	sha := shaHex(raw)
	body := dedupe.Encode(raw)
	pw := &procWrite{sha: sha, start: time.Now()}
	back := 50 * time.Millisecond
	var downSince time.Time
	for {
		for _, b := range bases {
			pw.tries++
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			req, _ := http.NewRequestWithContext(ctx, http.MethodPut, "http://"+b+"/chunk/"+sha, bytes.NewReader(body))
			req.Header.Set("X-Sfs-Codec", "1")
			resp, err := w.hc.Do(req)
			if err == nil {
				msg, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				if resp.StatusCode == 200 {
					cancel()
					pw.ok, pw.end = true, time.Now()
					return pw
				}
				err = fmt.Errorf("%d %s", resp.StatusCode, strings.TrimSpace(string(msg)))
			}
			cancel()
			pw.err = err.Error()
		}
		if downSince.IsZero() {
			downSince = time.Now()
		}
		if time.Since(downSince) >= 60*time.Second {
			pw.end = time.Now()
			return pw
		}
		time.Sleep(back/2 + time.Duration(rand.Int63n(int64(back))))
		back = min(2*back, time.Second)
	}
}

// run starts n writers, half of them clients of node 0, half of node 1.
func (w *procWriters) run(ns [2]*procNode, n int) {
	w.stop = make(chan struct{})
	w.hc = &http.Client{Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	for i := range n {
		bases := []string{ns[i%2].http, ns[1-i%2].http}
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			for {
				select {
				case <-w.stop:
					return
				default:
				}
				pw := w.write(bases, randChunk(64<<10))
				w.mu.Lock()
				w.writes = append(w.writes, pw)
				w.mu.Unlock()
				time.Sleep(50 * time.Millisecond) // paced: the fake S3 holds every chunk in memory
			}
		}()
	}
}

func (w *procWriters) halt() {
	close(w.stop)
	w.wg.Wait()
}

// window: of the writes that started in [from, to): how many, failed, and
// the slowest one's time.
func (w *procWriters) window(from, to time.Time) (n, failed int, slowest time.Duration) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, pw := range w.writes {
		if pw.start.Before(from) || !pw.start.Before(to) {
			continue
		}
		n++
		if !pw.ok {
			failed++
		}
		slowest = max(slowest, pw.end.Sub(pw.start))
	}
	return
}

// stall: the longest time in [from, to) with no write acked.
func (w *procWriters) stall(from, to time.Time) time.Duration {
	w.mu.Lock()
	var ends []time.Time
	for _, pw := range w.writes {
		if pw.ok && !pw.end.Before(from) && pw.end.Before(to) {
			ends = append(ends, pw.end)
		}
	}
	w.mu.Unlock()
	sort.Slice(ends, func(i, j int) bool { return ends[i].Before(ends[j]) })
	prev, worst := from, time.Duration(0)
	for _, e := range ends {
		worst = max(worst, e.Sub(prev))
		prev = e
	}
	return max(worst, to.Sub(prev))
}

// settle waits until both nodes have uploaded what they hold (with
// -durability peer an ack is two disks; S3 is write-behind): nothing
// pending upload and nothing left to the peer, twice in a row.
func settle(t *testing.T, ns [2]*procNode) time.Duration {
	t0, quiet := time.Now(), 0
	for time.Since(t0) < 90*time.Second {
		ok := true
		for _, n := range ns {
			st := n.stats()
			if st == nil || num(st, "s3_pending") != 0 || num(st, "pair_deferred") != 0 {
				ok = false
			}
		}
		if quiet = map[bool]int{true: quiet + 1, false: 0}[ok]; quiet >= 2 {
			return time.Since(t0)
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Fatalf("the pair did not finish its uploads in 90 s")
	return 0
}

// readBack: every acked write reads back (its bytes hash to its name) from a fresh
// metad with an empty cache and no peer (S3 alone).
func readBack(t *testing.T, w *procWriters, bin string, s3 procS3) int {
	dir := t.TempDir()
	lf, _ := os.Create(filepath.Join(dir, "reader.log"))
	defer lf.Close()
	n := &procNode{ops: freeAddr(t), http: freeAddr(t), dir: filepath.Join(dir, "c"), log: lf, t: t, bin: bin, s3: s3, alone: true, durability: "s3"}
	n.start()
	defer n.kill()
	w.mu.Lock()
	defer w.mu.Unlock()
	acked := 0
	for _, pw := range w.writes {
		if !pw.ok {
			continue
		}
		acked++
		resp, err := http.Get("http://" + n.http + "/chunk/" + pw.sha)
		if err != nil {
			t.Fatalf("read back %s: %v", pw.sha, err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		raw, err := dedupe.Decode(b)
		if resp.StatusCode != 200 || err != nil || shaHex(raw) != pw.sha {
			t.Fatalf("acked chunk %s (acked %v) does not read back from S3: %d %v", pw.sha, pw.end.Format("15:04:05.000"), resp.StatusCode, err)
		}
	}
	return acked
}

func procDown() time.Duration {
	if d, err := time.ParseDuration(os.Getenv("SFS_PAIR_DOWN")); err == nil {
		return d
	}
	return 15 * time.Second
}

func procSkip(t *testing.T) {
	if os.Getenv("SFS_PAIR_PROC") == "" {
		t.Skip("SFS_PAIR_PROC=1 runs the metad process tests")
	}
}

func num(m map[string]any, k string) float64 { f, _ := m[k].(float64); return f }

// Kill -9 one metad of the pair in the middle of a write stream: writes go
// on within seconds, none fails, and every acked chunk is in S3. The node
// comes back and the pair pairs again.
//
// Both durabilities: with -durability peer a paired ack is not in S3 yet
// and the primary leaves its upload to the replica, so the chunks the node
// takes over at the switch must reach S3 for the read-back to pass.
func TestPairProcPeerDown(t *testing.T) {
	procSkip(t)
	for _, d := range []string{"s3", "peer"} {
		t.Run(d, func(t *testing.T) { procPeerDown(t, d) })
	}
}

func procPeerDown(t *testing.T, durability string) {
	ns, s3, bin := newProcPair(t, durability)
	w := &procWriters{}
	w.run(ns, 4)
	time.Sleep(3 * time.Second)
	killed := time.Now()
	ns[1].kill()
	down := procDown()
	time.Sleep(down)
	restarted := time.Now()
	ns[1].start()
	back := time.Time{}
	for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if st := ns[0].stats(); st != nil && st["pair_solo"] != nil && num(st, "pair_solo") == 0 {
			back = time.Now()
			break
		}
	}
	time.Sleep(3 * time.Second)
	w.halt()
	end := time.Now()

	nb, fb, sb := w.window(killed.Add(-3*time.Second), killed)
	nd, fd, sd := w.window(killed, restarted)
	na, fa, sa := w.window(restarted, end)
	stall := w.stall(killed, restarted)
	st0 := ns[0].stats()
	t.Logf("paired: %d writes, %d failed, slowest %v", nb, fb, sb.Round(time.Millisecond))
	t.Logf("peer down %v: %d writes, %d failed, slowest %v, longest time with no ack %v", down, nd, fd, sd.Round(time.Millisecond), stall.Round(time.Millisecond))
	again := "never (in 15 s)"
	if !back.IsZero() {
		again = back.Sub(restarted).Round(time.Millisecond).String() + " after the restart"
	}
	t.Logf("peer back: %d writes, %d failed, slowest %v; paired again: %s", na, fa, sa.Round(time.Millisecond), again)
	t.Logf("node 0 stats: solo_switches %v solo_backs %v solo_puts %v solo_ms %v peer_fails %v pair_taken_over %v",
		st0["pair_solo_switches"], st0["pair_solo_backs"], st0["pair_solo_puts"], st0["pair_solo_ms"], st0["peer_fails"], st0["pair_taken_over"])
	peerPuts := num(ns[1].stats(), "puts")

	// pairing resumed: a PUT to node 0 now is on node 1 too
	raw := randChunk(64 << 10)
	pw := w.write([]string{ns[0].http}, raw)
	resp, err := http.Head("http://" + ns[1].http + "/chunk/" + pw.sha + "?local=1")
	onPeer := err == nil && resp.StatusCode == 200
	t.Logf("uploads settled %v after the writes stopped", settle(t, ns).Round(time.Millisecond))
	acked := readBack(t, w, bin, s3)
	t.Logf("read back from S3 alone: %d acked chunks, each hashing to its name; node 1 stored %v chunks after its restart", acked, peerPuts)

	if fb+fd+fa != 0 {
		t.Errorf("%d client writes failed", fb+fd+fa)
	}
	if stall > 10*time.Second {
		t.Errorf("writes stalled %v with the peer down", stall)
	}
	if back.IsZero() || !pw.ok || !onPeer {
		t.Errorf("not paired again: back %v, PUT ok %v, on the peer %v", !back.IsZero(), pw.ok, onPeer)
	}
}

// Crash during the switch: node 1 is killed and, while node 0 is
// switching to writing alone (its PUTs found the peer down and are
// uploading), node 0 is killed too. Both come back. No acked chunk is lost
// and no client write fails (they wait out the outage, as clients do).
func TestPairProcCrashDuringSwitch(t *testing.T) {
	procSkip(t)
	ns, s3, bin := newProcPair(t, "peer")
	w := &procWriters{}
	w.run(ns, 4)
	time.Sleep(3 * time.Second)
	ns[1].kill()
	// node 0 is killed as soon as it has switched: its chunks taken over at
	// the switch and its first solo PUTs are on their way to S3 (an older
	// build never switches: 30 ms after the peer died)
	switched, older := false, false
	for deadline := time.Now().Add(3 * time.Second); time.Now().Before(deadline); time.Sleep(2 * time.Millisecond) {
		st := ns[0].stats()
		if st != nil && st["pair_solo_switches"] == nil {
			older = true
			time.Sleep(30 * time.Millisecond)
			break
		}
		if num(st, "pair_solo_switches") >= 1 {
			switched = true
			t.Logf("node 0 switched: %v taken over, %v solo PUTs acked, %v pending upload, when killed", st["pair_taken_over"], st["pair_solo_puts"], st["s3_pending"])
			break
		}
	}
	ns[0].kill()
	if !switched && !older {
		t.Fatal("node 0 did not switch to writing alone within 3 s of its peer's death")
	}
	bothDown := time.Now()
	time.Sleep(time.Second)
	ns[0].start()
	time.Sleep(2 * time.Second)
	ns[1].start()
	up := time.Now()
	time.Sleep(5 * time.Second)
	w.halt()
	n, failed, slowest := w.window(time.Time{}, time.Now())
	stall := w.stall(bothDown, up)
	t.Logf("uploads settled %v after the writes stopped", settle(t, ns).Round(time.Millisecond))
	acked := readBack(t, w, bin, s3)
	t.Logf("%d writes, %d failed, slowest %v, longest time with no ack from both down to both up %v; %d acked chunks read back from S3 alone",
		n, failed, slowest.Round(time.Millisecond), stall.Round(time.Millisecond), acked)
	if failed != 0 {
		t.Errorf("%d client writes failed", failed)
	}
}
