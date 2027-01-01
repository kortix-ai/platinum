package main

import (
	"flag"
	"fmt"
	"math/rand"
	"os"
	"os/signal"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
)

// mounts: many read/write sessions of ONE volume held by one process, the
// metad side of N mounts attached to a single shared volume.
//
//	sfsload mounts -vol shared -n 1000 -conc 1000 -active 20 -rate 15 -go /tmp/go
//
// Phase 1 starts -n client sessions (leases on), -conc at a time, and
// reports the attach latency of each and the time until all are ready.
// Phase 2 holds them for -hold. Once the -go file exists (or at once when
// -go is empty), -active of them run ops at -rate per second together:
// half are a create+write+fsync of a new file in the session's own dir,
// half a lookup+open+read of a file another active session wrote. Every
// -every it reports the window's op latencies, the process RSS and the
// sessions' summed client counters. On SIGINT/SIGTERM or at the end of
// -hold it releases and closes every session and reports how long that took.
func runMounts(args []string) error {
	var c common
	fs := flag.NewFlagSet("mounts", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "shared", "volume")
	n := fs.Int("n", 1000, "sessions this process holds")
	conc := fs.Int("conc", 1000, "sessions started at once")
	active := fs.Int("active", 0, "sessions that run ops")
	rate := fs.Float64("rate", 0, "ops per second, all active sessions together")
	size := fs.Int("size", 2048, "bytes per written file")
	hold := fs.Duration("hold", 10*time.Minute, "how long to hold the sessions once all are ready")
	goFile := fs.String("go", "", "start the ops once this file exists (empty: at once)")
	every := fs.Duration("every", 15*time.Second, "report interval")
	wdir := fs.String("dir", "mounts", "top dir of the active sessions' dirs")
	fs.Parse(args)
	c.start()
	if c.id == "" {
		h, _ := os.Hostname()
		c.id = fmt.Sprintf("%s-%d", h, os.Getpid())
	}

	// ---- phase 1: attach ----
	cls := make([]*client2.Client, *n)
	attach := make([]time.Duration, *n)
	var errs sync.Map
	var nerr atomic.Int64
	sem := make(chan struct{}, max(1, *conc))
	var wg sync.WaitGroup
	t0 := time.Now()
	for i := range cls {
		wg.Add(1)
		sem <- struct{}{}
		go func(i int) {
			defer wg.Done()
			defer func() { <-sem }()
			ts := time.Now()
			cl, err := c.client(*vol, fmt.Sprintf("m%05d", i), false)
			if err != nil {
				nerr.Add(1)
				k := addrRE.ReplaceAllString(err.Error(), "ADDR") // one kind, not one per port
				if len(k) > 120 {
					k = k[:120]
				}
				v, _ := errs.LoadOrStore(k, new(atomic.Int64))
				v.(*atomic.Int64).Add(1)
				return
			}
			attach[i] = time.Since(ts)
			cls[i] = cl
		}(i)
	}
	wg.Wait()
	allReady := time.Since(t0)
	var ok []time.Duration
	for i, cl := range cls {
		if cl != nil {
			ok = append(ok, attach[i])
		}
	}
	sort.Slice(ok, func(i, j int) bool { return ok[i] < ok[j] })
	em := map[string]int64{}
	errs.Range(func(k, v any) bool { em[k.(string)] = v.(*atomic.Int64).Load(); return true })
	emit(map[string]any{"mounts_ready": len(ok), "errors": nerr.Load(), "error_kinds": em, "all_ready_s": allReady.Seconds(),
		"attach_p50_ms": pct(ok, .5), "attach_p90_ms": pct(ok, .9), "attach_p99_ms": pct(ok, .99), "attach_max_ms": pct(ok, 1),
		"rss_mb": rssMB(), "conc": *conc})

	live := make([]*client2.Client, 0, len(ok))
	for _, cl := range cls {
		if cl != nil {
			live = append(live, cl)
		}
	}

	// ---- phase 2: hold, with -active sessions running ops ----
	stop := make(chan struct{})
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	na := min(*active, len(live))
	type actSess struct {
		cl      *client2.Client
		dir     uint64
		written atomic.Int64
	}
	acts := make([]*actSess, na)
	var win atomic.Pointer[lat]
	win.Store(newLat())
	total := newLat()
	var opsDone atomic.Int64
	if na > 0 && *rate > 0 {
		go func() {
			if *goFile != "" {
				for {
					if _, err := os.Stat(*goFile); err == nil {
						break
					}
					select {
					case <-stop:
						return
					case <-time.After(200 * time.Millisecond):
					}
				}
			}
			for i := range acts {
				a := &actSess{cl: live[i]}
				d, e := mkdirP(a.cl, []string{*wdir, fmt.Sprintf("%s-s%d", c.id, i)})
				if e != 0 {
					emit(map[string]any{"error": fmt.Sprintf("active %d: workdir: %v", i, e)})
					return
				}
				a.dir = d
				acts[i] = a
			}
			emit(map[string]any{"ops_started": na, "rate": *rate})
			per := *rate / float64(na)
			for i := range acts {
				go func(i int) {
					a := acts[i]
					rng := rand.New(rand.NewSource(int64(i) + time.Now().UnixNano()))
					next := time.Now().Add(time.Duration(rng.ExpFloat64() / per * float64(time.Second)))
					buf := make([]byte, *size)
					for {
						select {
						case <-stop:
							return
						case <-time.After(time.Until(next)):
						}
						next = next.Add(time.Duration(rng.ExpFloat64() / per * float64(time.Second)))
						// read a file another active session wrote (half the ops,
						// once there is one), else write a new one
						if o := acts[rng.Intn(na)]; o != a && rng.Intn(2) == 0 && o.written.Load() > 0 {
							name := fmt.Sprintf("f%07d", rng.Int63n(o.written.Load()))
							t := time.Now()
							e := readFile(a.cl, o.dir, name, *size)
							d := time.Since(t)
							win.Load().add("read", d, e)
							total.add("read", d, e)
						} else {
							k := a.written.Load()
							rng.Read(buf)
							t := time.Now()
							ino, e := a.cl.LibCreateFile(a.dir, fmt.Sprintf("f%07d", k), buf)
							if e == 0 {
								e = a.cl.LibFsync(ino)
							}
							d := time.Since(t)
							win.Load().add("create_write_fsync", d, e)
							total.add("create_write_fsync", d, e)
							if e == 0 {
								a.written.Add(1)
							}
						}
						opsDone.Add(1)
					}
				}(i)
			}
		}()
	}

	end := time.After(*hold)
	tk := time.NewTicker(*every)
	t1 := time.Now()
loop:
	for {
		select {
		case <-end:
			break loop
		case s := <-sig:
			emit(map[string]any{"signal": s.String()})
			break loop
		case <-tk.C:
			r := win.Swap(newLat()).report("window")
			r["held_s"] = int(time.Since(t1).Seconds())
			r["rss_mb"] = rssMB()
			r["ops_total"] = opsDone.Load()
			r["clients"] = sumStats(live)
			emit(r)
		}
	}
	close(stop)

	// ---- shutdown ----
	r := total.report("total")
	r["clients"] = sumStats(live)
	emit(r)
	t2 := time.Now()
	sem = make(chan struct{}, 256)
	for _, cl := range live {
		wg.Add(1)
		sem <- struct{}{}
		go func(cl *client2.Client) {
			defer wg.Done()
			defer func() { <-sem }()
			cl.ReleaseAll()
			cl.Close()
		}(cl)
	}
	wg.Wait()
	emit(map[string]any{"closed": len(live), "close_s": time.Since(t2).Seconds()})
	return nil
}

var addrRE = regexp.MustCompile(`\d+\.\d+\.\d+\.\d+:\d+`)

// readFile: lookup+open+read of parent/name, as cat would (the bytes must
// be all there).
func readFile(cl *client2.Client, parent uint64, name string, size int) syscall.Errno {
	f, e := cl.OpenName(parent, name, false)
	if e != 0 {
		return e
	}
	b, _, e := f.ReadAll()
	f.Close()
	if e == 0 && len(b) != size {
		return syscall.EIO
	}
	return e
}

// sumStats: the sessions' client counters summed (p99 fields: the max).
func sumStats(cls []*client2.Client) map[string]any {
	keys := []string{"events", "events_remote", "reconnects", "resyncs", "catchups", "pings", "dead_conns", "req_timeouts",
		"renew_fails", "renew_slow", "lease_losses", "lease_fences", "leases", "recalls", "reqs"}
	maxKeys := []string{"frame_wait_us_p99", "apply_lag_us_p99", "req_rtt_us_p99", "renew_max_us"}
	out := map[string]any{}
	sums := map[string]int64{}
	maxs := map[string]int64{}
	conn := 0
	for _, cl := range cls {
		st := cl.Stats()
		if b, _ := st["connected"].(bool); b {
			conn++
		}
		for _, k := range keys {
			sums[k] += toI64(st[k])
		}
		for _, k := range maxKeys {
			maxs[k] = max(maxs[k], toI64(st[k]))
		}
	}
	for k, v := range sums {
		out[k] = v
	}
	for k, v := range maxs {
		out["max_"+k] = v
	}
	out["connected"] = conn
	return out
}

func toI64(v any) int64 {
	switch x := v.(type) {
	case int64:
		return x
	case int:
		return int64(x)
	case float64:
		return int64(x)
	case uint64:
		return int64(x)
	}
	return 0
}

func rssMB() int64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, ln := range strings.Split(string(b), "\n") {
		if f := strings.Fields(ln); len(f) >= 2 && f[0] == "VmRSS:" {
			kb, _ := strconv.ParseInt(f[1], 10, 64)
			return kb >> 10
		}
	}
	return 0
}
