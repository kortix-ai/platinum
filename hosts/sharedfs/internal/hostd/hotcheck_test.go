package hostd

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/checker"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/metad"
)

// The history checker through hostd with the hot-file writers (harness:
// SFS_HOTCHECK=<duration> runs it; SFS_HOTCHECK_DIRECT=1 runs it direct to
// metad instead; SFS_HOTCHECK_KILLS=n restarts metad n times).
func TestHotCheckThroughHostd(t *testing.T) {
	ds := os.Getenv("SFS_HOTCHECK")
	if ds == "" {
		t.Skip("SFS_HOTCHECK unset")
	}
	d, err := time.ParseDuration(ds)
	if err != nil {
		t.Fatal(err)
	}
	r := newRig(t, 2, nil)
	addr := r.hOps
	if os.Getenv("SFS_HOTCHECK_DIRECT") == "1" {
		addr = strings.Join(r.mdOps, ",")
	}
	var faults []checker.Fault
	if n := os.Getenv("SFS_HOTCHECK_KILLS"); n != "" {
		var k int
		for _, c := range n {
			k = k*10 + int(c-'0')
		}
		for i := 1; i <= k; i++ {
			i := i
			if os.Getenv("SFS_HOTCHECK_DROP") == "1" && i%3 != 0 {
				// hostd loses its upstream connection (metad stays up): it
				// reconnects and resends everything in flight at once
				faults = append(faults, checker.Fault{At: float64(i) / float64(k+1), Name: "upstream-drop", Fn: func() string {
					r.h.mu.Lock()
					v := r.h.vols["hv"]
					r.h.mu.Unlock()
					u := v.ups[0]
					u.wmu.Lock()
					gen, n := u.gen, u.inflightN()
					u.wmu.Unlock()
					u.broken(gen, errors.New("test: upstream dropped"))
					return fmt.Sprintf("upstream dropped with %d in flight", n)
				}})
				continue
			}
			if os.Getenv("SFS_HOTCHECK_HOSTD") == "1" && i%2 == 0 {
				faults = append(faults, checker.Fault{At: float64(i) / float64(k+1), Name: "hostd-kill", Fn: func() string {
					hc := r.h.cfg
					r.h.Close()
					time.Sleep(300 * time.Millisecond)
					r.startHostd(hc)
					return "hostd restarted"
				}})
				continue
			}
			faults = append(faults, checker.Fault{At: float64(i) / float64(k+1), Name: "kill", Fn: func() string { return r.restartMetad(i % 2) }})
		}
	}
	ops, subs, final, notes, counts, err := checker.Run(checker.Config{Addr: addr, HTTP: r.hHTTP, Vol: "hv", Clients: 4, Holders: 1, Lockers: 1,
		Names: 6, Duration: d, Seed: 11, Hot: 2, HotWriters: 8, CrashOdds: 0, Faults: faults})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("counts %v", counts)
	for _, n := range notes {
		if strings.HasPrefix(n, "ANOMALY") {
			t.Error(n)
		}
	}
	rep := checker.Check(ops, subs, final)
	t.Logf("ops=%d committed=%d errnos=%v anomalies=%d", rep.Ops, rep.Committed, rep.Errnos, len(rep.Anomalies))
	for i, a := range rep.Anomalies {
		if i < 30 {
			t.Error(a)
		}
	}
}

// restartMetad kills metad i and starts a fresh one on the same addresses
// and the same KV (a process restart: in-memory state gone, the store kept).
func (r *rig) restartMetad(i int) string {
	r.mds[i].Close()
	cfg := metad.DefaultConfig()
	cfg.Prefix, cfg.Chunks, cfg.Fsync = "sfstest", r.t.TempDir(), false
	cfg.LeaseTTL = 3 * time.Second
	s, err := metad.New(cfg, r.kv)
	if err != nil {
		return err.Error()
	}
	var ol, hl net.Listener
	for k := 0; k < 100; k++ {
		if ol, err = net.Listen("tcp", r.mdOps[i]); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		return err.Error()
	}
	for k := 0; k < 100; k++ {
		if hl, err = net.Listen("tcp", r.mdHTTP[i]); err == nil {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		return err.Error()
	}
	s.Serve(ol, hl)
	r.mds[i] = s
	return "restarted " + r.mdOps[i]
}
