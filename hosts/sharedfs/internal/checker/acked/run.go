package acked

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/checker"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/netfault"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type AckedConfig struct {
	Addr, HTTP, Vol string
	Holders         int
	Duration        time.Duration
	TTL             time.Duration // metad's lease TTL
	ReqTimeout      time.Duration // the holders' request deadline
	Faults          int           // number of faults (partitions + kills), spread over the run
	KillShare       float64       // share of faults that are SIGKILLs (rest: partitions > TTL)
	ShortShare      float64       // share of partitions shorter than TTL/2
	ConflictOdds    float64       // a long fault gets a conflicting write in the holder's dir
	Dir             string        // caches, logs
	Exe             string        // binary with the check-acked-child command (default: this one)
	Cut             string        // "proxy" (userspace blackhole) | "nft" (sudo nft drop rules on the proxy ports, loopback)
	ExtraFault      string        // shell command run at 1/3 and 2/3 of the run (e.g. kill our metad unit)
	OpRate          int           // ops/s per holder (0 = unbounded)
	NoPair          bool          // no shared-mode writer/reader pair (client-level read check)
	NoStreamPause   bool          // no stream pauses of the pair's reader / the proof pair's Q (fault: a lagging subscriber)
	OpenPause       time.Duration // demo builds: client2 open pause in the holders (0 = off)
	ReaderLag       time.Duration // pair reader: per-event apply delay, on 5 s / off 5 s (a lagging stream)
	Seed            int64
	Logf            func(string, ...any)
}

type holder struct {
	id         string
	cache, log string
	pops, phtp *netfault.Proxy
	cmd        *exec.Cmd
	done       chan struct{}
	mu         sync.Mutex
}

func (cfg *AckedConfig) logf(f string, a ...any) {
	if cfg.Logf != nil {
		cfg.Logf("[%d] "+f, append([]any{time.Now().UnixMilli()}, a...)...)
	}
}

// RunAcked runs the acked workload with faults and checks it.
func RunAcked(cfg AckedConfig) (*AckedReport, error) {
	if cfg.Exe == "" {
		cfg.Exe, _ = os.Executable()
	}
	if cfg.TTL == 0 {
		cfg.TTL = 10 * time.Second
	}
	if cfg.ReqTimeout == 0 {
		cfg.ReqTimeout = 15 * time.Second
	}
	if cfg.Cut == "" {
		cfg.Cut = "proxy"
	}
	rng := rand.New(rand.NewSource(cfg.Seed))
	os.MkdirAll(cfg.Dir, 0o755)
	// holder logs are append-only and a restarted holder continues its
	// log: logs of an earlier run (another volume) would be checked against
	// this run's tree and report its dirs missing and its losses as having
	// no conflicting change
	if old, _ := filepath.Glob(filepath.Join(cfg.Dir, "h*.jsonl")); len(old) > 0 {
		return nil, fmt.Errorf("work dir %s has holder logs of an earlier run (%s): use a fresh -dir", cfg.Dir, old[0])
	}
	// each holder's top dir is made by another client, so the holder leases
	// its working subdirs one by one (a lost or recalled one only cools
	// that subdir, not the holder's whole tree)
	setup := checker.Dial(cfg.Addr, cfg.Vol, "acked-setup", false, nil)
	for i := 0; i < cfg.Holders; i++ {
		setup.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OMkdir, Parent: wire2.RootIno, Name: fmt.Sprintf("ah%d", i)}}, time.Minute)
	}
	setup.Close()
	var hs []*holder
	for i := 0; i < cfg.Holders; i++ {
		h := &holder{id: fmt.Sprintf("ah%d", i), cache: filepath.Join(cfg.Dir, fmt.Sprintf("cache%d", i)), log: filepath.Join(cfg.Dir, fmt.Sprintf("h%d.jsonl", i))}
		var err error
		if h.pops, err = netfault.Listen("127.0.0.1:0", cfg.Addr); err != nil {
			return nil, err
		}
		if h.phtp, err = netfault.Listen("127.0.0.1:0", cfg.HTTP); err != nil {
			return nil, err
		}
		hs = append(hs, h)
		if err := cfg.start(h, rng.Int63()); err != nil {
			return nil, err
		}
	}
	nf := &nftCut{}
	if cfg.Cut == "nft" {
		if err := nf.setup(); err != nil {
			return nil, err
		}
		defer nf.teardown()
	}
	cut := func(h *holder) {
		if cfg.Cut == "nft" {
			nf.cut(h)
		} else {
			h.pops.Cut()
			h.phtp.Cut()
		}
	}
	heal := func(h *holder) {
		if cfg.Cut == "nft" {
			nf.heal(h)
		} else {
			h.pops.Heal()
			h.phtp.Heal()
		}
	}
	cw := checker.Dial(cfg.Addr, cfg.Vol, "conflict-writer", false, nil)
	defer cw.Close()
	var conflicts = map[string][]Conflict{}
	nconf := 0
	conflict := func(h *holder) {
		// the newest working dirs first (the newest may exist only in the
		// holder's unflushed batch)
		for _, dir := range recentDirs(h.log, 500) {
			nconf++
			name := fmt.Sprintf("cw-%d", nconf)
			// T = when the create was SENT: the earliest it can have broken
			// the holder's lease (the holder may see the loss before this
			// client sees its answer)
			t := time.Now().UnixNano()
			a, _ := cw.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OCreate, Parent: dir, Name: name, Excl: true, Mode: 0o644}}, 2*time.Minute)
			if a != nil && a.Errno == 0 {
				conflicts[h.id] = append(conflicts[h.id], Conflict{Dir: dir, Name: name, T: t})
				cfg.logf("fault: conflicting create %s in %s's dir %d", name, h.id, dir)
				return
			}
			if a == nil || (a.Errno != wire2.ENOENT && a.Errno != wire2.EEXIST && !(a.Errno == wire2.EBUSY && strings.Contains(a.Detail, "shed"))) {
				// outcome unknown: it counts iff the final tree has it
				conflicts[h.id] = append(conflicts[h.id], Conflict{Dir: dir, Name: name, T: t, Maybe: true})
				cfg.logf("fault: conflicting create %s in %s's dir %d: outcome unknown (%+v)", name, h.id, dir, a)
			}
		}
		cfg.logf("fault: no conflicting create possible in %s's recent dirs", h.id)
	}
	start := time.Now()
	gap := cfg.Duration / time.Duration(cfg.Faults+1)
	extraAt := map[int]bool{}
	if cfg.ExtraFault != "" {
		extraAt[cfg.Faults/3], extraAt[2*cfg.Faults/3] = true, true
	}
	counts := map[string]int{}
	for i := 0; i < cfg.Faults; i++ {
		time.Sleep(time.Until(start.Add(time.Duration(i+1) * gap)))
		if extraAt[i] {
			out, err := exec.Command("sh", "-c", cfg.ExtraFault).CombinedOutput()
			cfg.logf("fault: extra %q: %v %s", cfg.ExtraFault, err, strings.TrimSpace(string(out)))
			counts["extra"]++
		}
		h := hs[rng.Intn(len(hs))]
		withConflict := rng.Float64() < cfg.ConflictOdds
		switch x := rng.Float64(); {
		case x < cfg.KillShare:
			counts["kill"]++
			cfg.logf("fault %d: SIGKILL %s (conflict=%v)", i, h.id, withConflict)
			h.kill()
			if withConflict {
				time.Sleep(cfg.TTL + 2*time.Second) // its lease has expired at metad
				conflict(h)
				counts["kill+conflict"]++
			} else {
				time.Sleep(time.Duration(rng.Int63n(int64(2 * cfg.TTL))))
			}
			if err := cfg.start(h, rng.Int63()); err != nil {
				return nil, err
			}
		case x < cfg.KillShare+(1-cfg.KillShare)*cfg.ShortShare:
			counts["short_partition"]++
			d := time.Duration(rng.Int63n(int64(cfg.TTL / 2)))
			cfg.logf("fault %d: partition %s for %v (< TTL/2)", i, h.id, d)
			cut(h)
			time.Sleep(d)
			heal(h)
		default:
			counts["long_partition"]++
			d := cfg.TTL*3/2 + time.Duration(rng.Int63n(int64(cfg.TTL*3/2)))
			if withConflict {
				d = max(d, cfg.TTL+4*time.Second) // the conflict lands inside the partition
			}
			cfg.logf("fault %d: partition %s for %v (> TTL %v, conflict=%v)", i, h.id, d.Round(time.Millisecond), cfg.TTL, withConflict)
			t0 := time.Now()
			cut(h)
			if withConflict {
				time.Sleep(cfg.TTL + 2*time.Second)
				conflict(h)
				counts["partition+conflict"]++
			}
			time.Sleep(time.Until(t0.Add(d)))
			heal(h)
		}
	}
	time.Sleep(time.Until(start.Add(cfg.Duration)))
	// stop: heal everything, graceful exit (flush + release), and once more
	// if a journal was left behind (it replays on start)
	for _, h := range hs {
		heal(h)
	}
	var wg sync.WaitGroup
	for _, h := range hs {
		wg.Add(1)
		go func(h *holder) { defer wg.Done(); h.stop(cfg.ReqTimeout*4 + 30*time.Second) }(h)
	}
	wg.Wait()
	for round := 0; round < 5; round++ {
		left := 0
		for _, h := range hs {
			if js, _ := filepath.Glob(filepath.Join(h.cache, "journal-*")); len(js) > 0 {
				left++
				cfg.logf("%s left %d journal(s): replaying them (-replay-only)", h.id, len(js))
				if err := cfg.startOpt(h, rng.Int63(), true); err == nil {
					<-h.done
				}
			}
		}
		if left == 0 {
			break
		}
	}
	rep := &AckedReport{Holders: len(hs)}
	for _, h := range hs {
		lines, err := readALog(h.log)
		if err != nil {
			return nil, err
		}
		top := uint64(0)
		for try := 0; try < 20 && top == 0; try++ {
			a, _ := cw.Do(wire2.ReqL{Req: wire2.Req{Op: wire2.OLookup, Parent: wire2.RootIno, Name: h.id}}, time.Minute)
			if a != nil && a.Errno == 0 {
				top = a.Inode.Ino
			} else {
				time.Sleep(time.Second)
			}
		}
		final, err := readTree(cw, top)
		if err != nil {
			return nil, err
		}
		if b, err := json.Marshal(map[string]any{"final": final, "conflicts": conflicts[h.id]}); err == nil {
			os.WriteFile(filepath.Join(cfg.Dir, h.id+"-final.json"), b, 0o644) // for re-checks
		}
		CheckAcked(h.id, lines, final, conflicts[h.id], rep)
		rep.Inputs = append(rep.Inputs, AckedInput{h.id, lines, final, conflicts[h.id]})
		h.pops.Close()
		h.phtp.Close()
	}
	cfg.logf("faults: %v", counts)
	return rep, nil
}

// recentDirs: the holder's newest working dirs ("dir" lines of its log).
func recentDirs(path string, n int) []uint64 {
	lines, _ := readALog(path)
	var out []uint64
	for i := len(lines) - 1; i >= 0 && len(out) < n; i-- {
		if lines[i].Ph == "dir" {
			out = append(out, lines[i].Dir)
		}
	}
	return out
}

func (cfg *AckedConfig) start(h *holder, seed int64) error { return cfg.startOpt(h, seed, false) }

func (cfg *AckedConfig) startOpt(h *holder, seed int64, replayOnly bool) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	out, err := os.OpenFile(h.log+".out", os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	cmd := exec.Command(cfg.Exe, "check-acked-child", "-metad", h.pops.Addr(), "-http", h.phtp.Addr(), "-vol", cfg.Vol,
		"-id", h.id, "-cache", h.cache, "-log", h.log, "-seed", fmt.Sprint(seed), "-req-timeout", cfg.ReqTimeout.String(), fmt.Sprintf("-replay-only=%v", replayOnly), fmt.Sprintf("-op-rate=%d", cfg.OpRate), fmt.Sprintf("-pair=%v", !cfg.NoPair), fmt.Sprintf("-stream-pause=%v", !cfg.NoStreamPause), fmt.Sprintf("-open-pause=%v", cfg.OpenPause), fmt.Sprintf("-reader-lag=%v", cfg.ReaderLag))
	cmd.Stdout, cmd.Stderr = out, out
	if err := cmd.Start(); err != nil {
		return err
	}
	h.cmd = cmd
	h.done = make(chan struct{})
	go func(done chan struct{}) { cmd.Wait(); out.Close(); close(done) }(h.done)
	return nil
}

func (h *holder) kill() {
	h.mu.Lock()
	cmd, done := h.cmd, h.done
	h.mu.Unlock()
	if cmd != nil && cmd.Process != nil {
		cmd.Process.Signal(syscall.SIGKILL)
		<-done
	}
}

func (h *holder) stop(wait time.Duration) {
	h.mu.Lock()
	cmd, done := h.cmd, h.done
	h.mu.Unlock()
	if cmd == nil || cmd.Process == nil {
		return
	}
	cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-done:
	case <-time.After(wait):
		cmd.Process.Signal(syscall.SIGKILL)
		<-done
	}
}

// nftCut drops loopback traffic to/from a holder's proxy ports with rules in
// our own table (inet clienthard), never touching other tables.
type nftCut struct {
	mu    sync.Mutex
	rules map[*holder][]string
}

func nft(args ...string) (string, error) {
	out, err := exec.Command("sudo", append([]string{"nft"}, args...)...).CombinedOutput()
	return string(out), err
}

func (n *nftCut) setup() error {
	n.rules = map[*holder][]string{}
	if out, err := nft("add", "table", "inet", "clienthard"); err != nil {
		return fmt.Errorf("nft table: %v %s", err, out)
	}
	if out, err := nft("add", "chain", "inet", "clienthard", "out", "{ type filter hook output priority 0; policy accept; }"); err != nil {
		return fmt.Errorf("nft chain: %v %s", err, out)
	}
	return nil
}

func portOf(addr string) string { return addr[strings.LastIndex(addr, ":")+1:] }

func (n *nftCut) cut(h *holder) {
	n.mu.Lock()
	defer n.mu.Unlock()
	ports := portOf(h.pops.Addr()) + "," + portOf(h.phtp.Addr())
	for _, dir := range []string{"dport", "sport"} {
		nft("add", "rule", "inet", "clienthard", "out", "oifname", "lo", "tcp", dir, "{ "+ports+" }", "drop", "comment", h.id)
	}
}

func (n *nftCut) heal(h *holder) {
	n.mu.Lock()
	defer n.mu.Unlock()
	out, _ := nft("-a", "list", "chain", "inet", "clienthard", "out")
	for _, ln := range strings.Split(out, "\n") {
		if strings.Contains(ln, `comment "`+h.id+`"`) {
			if i := strings.Index(ln, "# handle "); i >= 0 {
				nft("delete", "rule", "inet", "clienthard", "out", "handle", strings.TrimSpace(ln[i+len("# handle "):]))
			}
		}
	}
}

func (n *nftCut) teardown() { nft("delete", "table", "inet", "clienthard") }
