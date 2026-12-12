package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"flag"
	"fmt"
	"math/rand"
	"os"
	"os/signal"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/client2"
)

// hostwriters: writers multiplexed over a few client sessions, the way one
// host's mount serves every sandbox on it.
//
//	sfsload hostwriters -vol shared -hosts 17 -writers 1700 -wrate 0.1 -layout sep -dur 5m -acks /tmp/acks
//
// -hosts sessions (one client each, leases on) carry -writers writers, dealt
// round robin. Each writer runs an open loop at -wrate ops/s, starting at a
// random phase: an op is create+write+fsync of a new -size byte file whose
// bytes are a function of its name (payload), either in the writer's own dir
// (-layout sep) or with every writer of every process in one dir (-layout
// one). A writer that falls more than one interval behind drops the slots
// it missed (counted as skipped) instead of bursting. Every acknowledged
// file (fsync returned 0) is appended to -acks, read back by verify from
// another process. Reports: every -every the window's latencies (op =
// create+write+fsync from its start; fsync alone), at the end the totals and
// a per-second timeline of acks, errors and the longest gap with no ack.
func runHostWriters(args []string) error {
	var c common
	fs := flag.NewFlagSet("hostwriters", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "shared", "volume")
	hosts := fs.Int("hosts", 17, "client sessions (simulated hosts) in this process")
	writers := fs.Int("writers", 1700, "writers in this process, dealt round robin over the sessions")
	wrate := fs.Float64("wrate", 0.1, "ops per second per writer")
	layout := fs.String("layout", "sep", "sep: a dir per writer | one: every writer in one dir")
	size := fs.Int("size", 1024, "bytes per file")
	dur := fs.Duration("dur", 5*time.Minute, "run time once the writers start")
	at := fs.Int64("at", 0, "start the writers at this unix time (0: once set up)")
	every := fs.Duration("every", 15*time.Second, "report interval")
	wdir := fs.String("dir", "hw", "top dir")
	acks := fs.String("acks", "", "append each acknowledged file here (dir path TAB name)")
	fs.Parse(args)
	c.start()
	if c.id == "" {
		h, _ := os.Hostname()
		c.id = fmt.Sprintf("%s-%d", h, os.Getpid())
	}
	if *layout != "sep" && *layout != "one" {
		return fmt.Errorf("-layout %q: sep or one", *layout)
	}

	// ---- set up: sessions, then every writer's dir ----
	cls := make([]*client2.Client, *hosts)
	var wg sync.WaitGroup
	var serr atomic.Value
	t0 := time.Now()
	for h := range cls {
		wg.Add(1)
		go func(h int) {
			defer wg.Done()
			cl, err := c.client(*vol, fmt.Sprintf("h%03d", h), false)
			if err != nil {
				serr.Store(err)
				return
			}
			cls[h] = cl
		}(h)
	}
	wg.Wait()
	if e, _ := serr.Load().(error); e != nil {
		return fmt.Errorf("session: %w", e)
	}
	type writer struct {
		h    int
		cl   *client2.Client
		path string
		dir  uint64
		tag  string
	}
	ws := make([]*writer, *writers)
	sem := make(chan struct{}, 64)
	var derr atomic.Value
	for i := range ws {
		h := i % *hosts
		w := &writer{h: h, cl: cls[h], tag: fmt.Sprintf("%s-h%03d-w%05d", c.id, h, i)}
		if *layout == "sep" {
			w.path = *wdir + "/" + w.tag
		} else {
			w.path = *wdir + "/one"
		}
		ws[i] = w
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			d, e := mkdirP(w.cl, strings.Split(w.path, "/"))
			if e == 0 {
				e = w.cl.LibFsync(d)
			}
			if e != 0 {
				derr.Store(fmt.Errorf("%s: %v", w.path, e))
				return
			}
			w.dir = d
		}()
	}
	wg.Wait()
	if e, _ := derr.Load().(error); e != nil {
		return fmt.Errorf("workdir: %w", e)
	}
	emit(map[string]any{"hostwriters_ready": len(ws), "hosts": len(cls), "layout": *layout, "wrate": *wrate,
		"offered_per_s": *wrate * float64(len(ws)), "setup_s": time.Since(t0).Seconds(), "rss_mb": rssMB()})

	var ackW *bufio.Writer
	var ackMu sync.Mutex
	if *acks != "" {
		f, err := os.OpenFile(*acks, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return err
		}
		defer f.Close()
		ackW = bufio.NewWriterSize(f, 1<<20)
		defer func() { ackMu.Lock(); ackW.Flush(); ackMu.Unlock() }()
	}

	if *at > 0 {
		time.Sleep(time.Until(time.Unix(*at, 0)))
	}
	start := time.Now()
	nsec := int(dur.Seconds()) + 1
	tlAck := make([]atomic.Int64, nsec+120)
	tlErr := make([]atomic.Int64, nsec+120)
	tlMax := make([]atomic.Int64, nsec+120) // max op latency (us) of the ops that ended in that second
	sec := func(t time.Time) int { return min(int(t.Sub(start)/time.Second), len(tlAck)-1) }
	var win atomic.Pointer[lat]
	win.Store(newLat())
	total := newLat()
	var acked, failed, skipped atomic.Int64
	stop := make(chan struct{})
	iv := time.Duration(float64(time.Second) / *wrate)
	var run sync.WaitGroup
	for i, w := range ws {
		run.Add(1)
		go func(i int, w *writer) {
			defer run.Done()
			rng := rand.New(rand.NewSource(int64(i)*7919 + start.UnixNano()))
			next := start.Add(time.Duration(rng.Int63n(int64(iv))))
			for seq := 0; ; seq++ {
				select {
				case <-stop:
					return
				case <-time.After(time.Until(next)):
				}
				if now := time.Now(); now.Sub(next) > iv {
					n := int64(now.Sub(next) / iv)
					skipped.Add(n)
					next = next.Add(time.Duration(n) * iv)
				}
				next = next.Add(iv)
				name := fmt.Sprintf("%s-%07d", w.tag, seq)
				t := time.Now()
				ino, e := w.cl.LibCreateFile(w.dir, name, payload(name, *size))
				tf := time.Now()
				if e == 0 {
					e = w.cl.LibFsync(ino)
				}
				end := time.Now()
				d := end.Sub(t)
				l := win.Load()
				l.add("create_write_fsync", d, e)
				total.add("create_write_fsync", d, e)
				if e == 0 {
					l.add("fsync", end.Sub(tf), 0)
					total.add("fsync", end.Sub(tf), 0)
				}
				s := sec(end)
				if e != 0 {
					failed.Add(1)
					tlErr[s].Add(1)
					continue
				}
				acked.Add(1)
				tlAck[s].Add(1)
				for us := d.Microseconds(); ; {
					m := tlMax[s].Load()
					if us <= m || tlMax[s].CompareAndSwap(m, us) {
						break
					}
				}
				if ackW != nil {
					ackMu.Lock()
					ackW.WriteString(w.path + "\t" + name + "\n")
					ackMu.Unlock()
				}
			}
		}(i, w)
	}

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	end := time.After(*dur)
	tk := time.NewTicker(*every)
	last, lastT := int64(0), start
loop:
	for {
		select {
		case <-end:
			break loop
		case s := <-sig:
			emit(map[string]any{"signal": s.String()})
			break loop
		case now := <-tk.C:
			r := win.Swap(newLat()).report("window")
			n := acked.Load()
			r["t_s"] = int(now.Sub(start).Seconds())
			r["acks_per_s"] = float64(n-last) / now.Sub(lastT).Seconds()
			r["failed"], r["skipped"] = failed.Load(), skipped.Load()
			r["rss_mb"] = rssMB()
			r["clients"] = sumStats(cls)
			emit(r)
			last, lastT = n, now
		}
	}
	close(stop)
	stopAt := time.Now()
	run.Wait() // the ops in flight finish (and are counted)
	el := stopAt.Sub(start).Seconds()

	// timeline: per second acks / errors / max latency, and the longest run
	// of seconds with no ack (the stall a failover costs)
	var tl []string
	gap, gapAt, cur := 0, -1, 0
	for s := 0; s < sec(time.Now())+1 && s < len(tlAck); s++ {
		a := tlAck[s].Load()
		tl = append(tl, fmt.Sprintf("%d:%d:%d:%d", s, a, tlErr[s].Load(), tlMax[s].Load()/1000))
		if a == 0 && s < int(el) {
			cur++
			if cur > gap {
				gap, gapAt = cur, s-cur+1
			}
		} else {
			cur = 0
		}
	}
	r := total.report("total")
	r["acked"], r["failed"], r["skipped"] = acked.Load(), failed.Load(), skipped.Load()
	r["acks_per_s"] = float64(acked.Load()) / el
	r["offered_per_s"] = *wrate * float64(len(ws))
	r["longest_no_ack_s"], r["longest_no_ack_from_s"] = gap, gapAt
	r["timeline_s_acks_errs_maxms"] = strings.Join(tl, " ")
	r["clients"] = sumStats(cls)
	emit(r)

	// release: every lease's batch commits before the session goes
	t2 := time.Now()
	for _, cl := range cls {
		wg.Add(1)
		go func(cl *client2.Client) {
			defer wg.Done()
			cl.ReleaseAll()
			cl.Close()
		}(cl)
	}
	wg.Wait()
	emit(map[string]any{"closed": len(cls), "close_s": time.Since(t2).Seconds()})
	return nil
}

// payload: the bytes of file name, size long; verify recomputes them.
func payload(name string, size int) []byte {
	b := make([]byte, 0, size+32)
	b = append(b, name...)
	b = append(b, '\n')
	h := sha256.Sum256([]byte(name))
	x := binary.LittleEndian.Uint64(h[:])
	for len(b) < size {
		x ^= x << 13
		x ^= x >> 7
		x ^= x << 17
		b = binary.LittleEndian.AppendUint64(b, x)
	}
	return b[:size]
}

// verify reads back every file named in -acks (as hostwriters wrote them)
// through fresh sessions of its own (leases off: each lookup and read is
// answered by metad) and checks every byte.
//
//	sfsload verify -vol shared -acks a1,a2,a3 -size 1024 -conc 64
func runVerify(args []string) error {
	var c common
	fs := flag.NewFlagSet("verify", flag.ExitOnError)
	c.flags(fs)
	vol := fs.String("vol", "shared", "volume")
	acks := fs.String("acks", "", "ack files, comma separated")
	size := fs.Int("size", 1024, "bytes per file (as written)")
	conc := fs.Int("conc", 64, "reads in flight")
	sessions := fs.Int("sessions", 4, "client sessions to read through")
	fs.Parse(args)
	c.start()
	type ent struct{ dir, name string }
	var all []ent
	for _, p := range strings.Split(*acks, ",") {
		b, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		for _, ln := range bytes.Split(b, []byte("\n")) {
			if d, n, ok := strings.Cut(string(ln), "\t"); ok {
				all = append(all, ent{d, n})
			}
		}
	}
	sort.Slice(all, func(i, j int) bool { return all[i].dir < all[j].dir })
	cls := make([]*client2.Client, max(1, *sessions))
	for i := range cls {
		cl, err := c.client(*vol, fmt.Sprintf("verify%d-%d", os.Getpid(), i), true)
		if err != nil {
			return err
		}
		cls[i] = cl
		defer cl.Close()
	}
	var dirs sync.Map
	var ok, missing, wrong, errs atomic.Int64
	var bad sync.Map
	q := make(chan int, 1024)
	var wg sync.WaitGroup
	t0 := time.Now()
	for w := 0; w < *conc; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			cl := cls[w%len(cls)]
			for i := range q {
				e := all[i]
				var dir uint64
				if v, hit := dirs.Load(e.dir); hit {
					dir = v.(uint64)
				} else {
					d, errno := lookupP(cl, strings.Split(e.dir, "/"), true)
					if errno != 0 {
						missing.Add(1)
						bad.LoadOrStore(e.dir, "dir:"+errno.Error())
						continue
					}
					dirs.Store(e.dir, d)
					dir = d
				}
				var got []byte
				var errno syscall.Errno
				for try := 0; try < 3; try++ {
					var f *client2.File
					if f, errno = cl.OpenName(dir, e.name, false); errno == 0 {
						got, _, errno = f.ReadAll()
						f.Close()
					}
					if errno == 0 || errno == syscall.ENOENT {
						break
					}
					time.Sleep(time.Second)
				}
				switch {
				case errno == syscall.ENOENT:
					missing.Add(1)
					bad.LoadOrStore(e.dir+"/"+e.name, "missing")
				case errno != 0:
					errs.Add(1)
					bad.LoadOrStore(e.dir+"/"+e.name, errno.Error())
				case !bytes.Equal(got, payload(e.name, *size)):
					wrong.Add(1)
					bad.LoadOrStore(e.dir+"/"+e.name, "content len "+strconv.Itoa(len(got)))
				default:
					ok.Add(1)
				}
			}
		}(w)
	}
	stop := make(chan struct{})
	go func() {
		tk := time.NewTicker(15 * time.Second)
		defer tk.Stop()
		for {
			select {
			case <-stop:
				return
			case <-tk.C:
				emit(map[string]any{"verify_progress": ok.Load() + missing.Load() + wrong.Load() + errs.Load(), "of": len(all)})
			}
		}
	}()
	for i := range all {
		q <- i
	}
	close(q)
	wg.Wait()
	close(stop)
	var sample []string
	bad.Range(func(k, v any) bool {
		sample = append(sample, k.(string)+"="+v.(string))
		return len(sample) < 20
	})
	emit(map[string]any{"verify_done": len(all), "ok": ok.Load(), "missing": missing.Load(), "wrong_content": wrong.Load(),
		"read_errors": errs.Load(), "sample_bad": sample, "s": time.Since(t0).Seconds()})
	return nil
}
