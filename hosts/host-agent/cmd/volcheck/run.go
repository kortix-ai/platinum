package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"math/rand"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Ev is one history entry: an operation a client issued, when, and what it
// was told. Res is ok (acknowledged), fail (refused: certainly not applied)
// or unknown (no answer: may or may not have been applied).
type Ev struct {
	N       int64     `json:"n"`
	Fam     int       `json:"fam"`
	W       int       `json:"w"`
	Vol     string    `json:"vol,omitempty"`
	Sbx     string    `json:"sbx,omitempty"`
	Mount   string    `json:"mount,omitempty"`
	Op      string    `json:"op"`
	Path    string    `json:"path,omitempty"`
	Tok     string    `json:"tok,omitempty"`
	Size    int64     `json:"size,omitempty"`
	T0      time.Time `json:"t0"`
	T1      time.Time `json:"t1"`
	Res     string    `json:"res"`
	Err     string    `json:"err,omitempty"`
	Commit  string    `json:"commit,omitempty"`
	Head    string    `json:"head,omitempty"`
	Mounted string    `json:"mounted,omitempty"`
	Outcome string    `json:"outcome,omitempty"`
	Target  string    `json:"target,omitempty"`
	NewVol  string    `json:"new_vol,omitempty"`
	Saw     *parsed   `json:"saw,omitempty"`
	Absent  bool      `json:"absent,omitempty"`
	Host    string    `json:"host,omitempty"`
	Note    string    `json:"note,omitempty"`
}

type runCfg struct {
	Families   int
	Writers    int
	Templates  []string
	Duration   time.Duration
	Paths      int
	Faults     []string
	FaultEvery time.Duration
	FaultHosts []string
	CPAddr     string
	Out        string
	Seed       int64
	StopStart  float64
	Prefix     string
	Modes      []string
	FaultGate  string // faults start once this file exists ("": at once)
}

type history struct {
	mu sync.Mutex
	f  *os.File
	n  atomic.Int64
}

func (h *history) add(e *Ev) {
	e.N = h.n.Add(1)
	if e.T1.IsZero() {
		e.T1 = time.Now()
	}
	b, _ := json.Marshal(e)
	h.mu.Lock()
	h.f.Write(append(b, '\n'))
	h.mu.Unlock()
}

func resOf(err error) (string, string) {
	if err == nil {
		return "ok", ""
	}
	if definite(err) {
		return "fail", err.Error()
	}
	return "unknown", err.Error()
}

type family struct {
	idx   int
	vol   volRow
	heads []string // acknowledged head commit ids, for fork/restore targets
	mu    sync.Mutex
}

func (f *family) noteHead(id string) {
	if id == "" {
		return
	}
	f.mu.Lock()
	f.heads = append(f.heads, id)
	f.mu.Unlock()
}

func (f *family) pickHead(rng *rand.Rand) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.heads) == 0 {
		return ""
	}
	return f.heads[rng.Intn(len(f.heads))]
}

type writer struct {
	fam  *family
	idx  int
	sbx  string
	mnt  string
	host string
	rng  *rand.Rand
	n    int
}

type runner struct {
	cfg   runCfg
	a     *api
	h     *history
	done  atomic.Bool
	quiet sync.RWMutex // a writer holds it shared per op; stop/start of a fault may not need it
	stats sync.Map
	fams  []*family
	ws    []*writer
	vols  sync.Map // every volume id this run made (forks too)
}

func (r *runner) count(k string) {
	v, _ := r.stats.LoadOrStore(k, new(atomic.Int64))
	v.(*atomic.Int64).Add(1)
}

func (r *runner) pathFor(rng *rand.Rand) string {
	i := rng.Intn(r.cfg.Paths)
	if i%4 == 3 {
		return fmt.Sprintf("/d%d/g%02d", i%3, i)
	}
	return fmt.Sprintf("/f%02d", i)
}

func sizeFor(rng *rand.Rand, tok string) int64 {
	lo := minSize(tok)
	var n int64
	switch x := rng.Float64(); {
	case x < 0.5:
		n = lo + rng.Int63n(4096)
	case x < 0.75:
		n = 4096 + rng.Int63n(200<<10)
	case x < 0.9:
		n = 200<<10 + rng.Int63n(1<<20)
	default:
		n = 1<<20 + 200<<10 + rng.Int63n(2<<20)
	}
	return max(n, lo)
}

func (r *runner) setup(ctx context.Context) error {
	for f := 0; f < r.cfg.Families; f++ {
		name := fmt.Sprintf("%s-f%d", r.cfg.Prefix, f)
		mode := r.cfg.Modes[f%len(r.cfg.Modes)]
		v, err := r.a.createVolume(ctx, name, mode)
		if err != nil {
			return fmt.Errorf("create volume %s: %w", name, err)
		}
		fam := &family{idx: f, vol: v}
		fam.noteHead(v.Head)
		r.fams = append(r.fams, fam)
		r.vols.Store(v.ID, name)
		r.h.add(&Ev{Fam: f, W: -1, Vol: v.ID, Op: "create-vol", T0: time.Now(), Res: "ok", Commit: v.Head, Note: name, Outcome: mode})
		for w := 0; w < r.cfg.Writers; w++ {
			// Spread over the templates; a host without room gives way to
			// the next template.
			t0 := time.Now()
			var s sbxRow
			var tpl string
			for try := 0; ; try++ {
				tpl = r.cfg.Templates[(f*r.cfg.Writers+w+try)%len(r.cfg.Templates)]
				s, err = r.a.createSandbox(ctx, tpl, v.ID)
				if err == nil {
					break
				}
				if try >= 2*len(r.cfg.Templates) {
					return fmt.Errorf("create sandbox on %s: %w", tpl, err)
				}
				log.Printf("create sandbox on %s: %v; trying the next template", tpl, err)
				time.Sleep(5 * time.Second)
			}
			if len(s.Mounts) != 1 {
				return fmt.Errorf("sandbox %s has %d mounts", s.ID, len(s.Mounts))
			}
			m := s.Mounts[0]
			wr := &writer{fam: fam, idx: w, sbx: s.ID, mnt: m.ID, host: hostName[s.HostID], rng: rand.New(rand.NewSource(r.cfg.Seed + int64(f*100+w)))}
			r.ws = append(r.ws, wr)
			r.writeMeta(time.Now())
			r.h.add(&Ev{Fam: f, W: w, Vol: v.ID, Sbx: s.ID, Mount: m.ID, Op: "mount", T0: t0, Res: "ok", Mounted: m.Mounted, Host: wr.host, Note: tpl})
			if _, err := r.a.exec(ctx, s.ID, []string{"mkdir", "-p", "/data/d0", "/data/d1", "/data/d2"}); err != nil {
				return fmt.Errorf("mkdir in %s: %w", s.ID, err)
			}
			log.Printf("family %d (%s) writer %d: %s mount %s on %s", f, mode, w, s.ID, m.ID, wr.host)
		}
	}
	return nil
}

func (r *runner) ev(w *writer, op string) *Ev {
	return &Ev{Fam: w.fam.idx, W: w.idx, Vol: w.fam.vol.ID, Sbx: w.sbx, Mount: w.mnt, Op: op, T0: time.Now(), Host: w.host}
}

func (r *runner) write(ctx context.Context, w *writer, p string) {
	w.n++
	tok := fmt.Sprintf("%s.%d.%d.%d", r.cfg.Prefix, w.fam.idx, w.idx, w.n)
	size := sizeFor(w.rng, tok)
	e := r.ev(w, "write")
	e.Path, e.Tok, e.Size = p, tok, size
	err := r.a.putFile(ctx, w.sbx, "/data"+p, gen(tok, size))
	e.Res, e.Err = resOf(err)
	r.h.add(e)
	r.count("write." + e.Res)
	if e.Res == "unknown" {
		r.read(ctx, w, p, "resolve")
	}
}

func (r *runner) del(ctx context.Context, w *writer, p string) {
	e := r.ev(w, "delete")
	e.Path = p
	err := r.a.delFile(ctx, w.sbx, "/data"+p)
	e.Res, e.Err = resOf(err)
	if ae, ok := err.(*apiErr); ok && fileGone(ae) {
		e.Res, e.Absent, e.Err = "ok", true, ""
		e.Note = trunc(ae.Body, 200) // what said "absent", for triage
	}
	r.h.add(e)
	r.count("delete." + e.Res)
	if e.Res == "unknown" {
		r.read(ctx, w, p, "resolve")
	}
}

func (r *runner) read(ctx context.Context, w *writer, p, note string) {
	e := r.ev(w, "read")
	e.Path, e.Note = p, note
	b, err := r.a.guestRead(ctx, w.sbx, "/data"+p)
	if ae, ok := err.(*apiErr); ok && fileGone(ae) {
		e.Res, e.Absent = "ok", true
		e.Note = strings.TrimSpace(e.Note + " " + trunc(ae.Body, 200))
	} else if err != nil {
		e.Res, e.Err = "unknown", err.Error()
	} else {
		pr := verify(b)
		e.Res, e.Saw = "ok", &pr
		if !pr.OK {
			r.count("read.corrupt")
			log.Printf("ANOMALY guest read %s:%s: %s", w.sbx, p, pr.Bad)
		}
	}
	r.h.add(e)
	r.count("read." + e.Res)
}

func (r *runner) commit(ctx context.Context, w *writer) {
	e := r.ev(w, "commit")
	c, err := r.a.commitMount(ctx, w.sbx, w.mnt)
	e.Res, e.Err = resOf(err)
	e.Commit, e.Head, e.Outcome = c.CommitID, c.Head, c.Outcome
	r.h.add(e)
	r.count("commit." + e.Res)
	w.fam.noteHead(c.Head)
}

func (r *runner) pull(ctx context.Context, w *writer, note string) bool {
	e := r.ev(w, "pull")
	e.Note = note
	p, err := r.a.pull(ctx, w.sbx, w.mnt)
	e.Res, e.Err = resOf(err)
	e.Mounted, e.Head = p.Mounted, p.Head
	if p.Commit != nil {
		e.Commit, e.Outcome = p.Commit.CommitID, p.Commit.Outcome
	}
	r.h.add(e)
	r.count("pull." + e.Res)
	w.fam.noteHead(p.Head)
	return e.Res == "ok"
}

func (r *runner) stopStart(ctx context.Context, w *writer) {
	e := r.ev(w, "stop")
	err := r.a.stop(ctx, w.sbx)
	e.Res, e.Err = resOf(err)
	r.h.add(e)
	r.count("stop." + e.Res)
	if err != nil {
		// Whatever state it is in, try to get it running again.
		if s, _ := r.a.sandbox(ctx, w.sbx); s.State == "running" {
			r.pull(ctx, w, "after-failed-stop")
			return
		}
	}
	time.Sleep(time.Duration(w.rng.Intn(5000)) * time.Millisecond)
	e = r.ev(w, "start")
	var s sbxRow
	for i := 0; i < 5; i++ {
		s, err = r.a.start(ctx, w.sbx)
		if err == nil {
			break
		}
		if cur, _ := r.a.sandbox(ctx, w.sbx); cur.State == "running" {
			s, err = cur, nil
			break
		}
		time.Sleep(10 * time.Second)
	}
	e.Res, e.Err = resOf(err)
	e.Host = hostName[s.HostID]
	for _, m := range s.Mounts {
		if m.ID == w.mnt {
			e.Mounted = m.Mounted
		}
	}
	r.h.add(e)
	r.count("start." + e.Res)
	if err == nil {
		w.host = e.Host
		for i := 0; i < 10 && !r.pull(ctx, w, "after-start"); i++ {
			time.Sleep(5 * time.Second)
		}
	}
}

func (r *runner) writerLoop(ctx context.Context, w *writer, wg *sync.WaitGroup) {
	defer wg.Done()
	for !r.done.Load() && ctx.Err() == nil {
		p := r.pathFor(w.rng)
		switch x := w.rng.Float64(); {
		case x < 0.45:
			r.write(ctx, w, p)
		case x < 0.58:
			r.del(ctx, w, p)
		case x < 0.70:
			r.read(ctx, w, p, "")
		case x < 0.80:
			r.commit(ctx, w)
		case x < 0.87:
			r.pull(ctx, w, "")
		case x < 0.87+r.cfg.StopStart:
			r.stopStart(ctx, w)
		default:
			time.Sleep(time.Duration(1000+w.rng.Intn(6000)) * time.Millisecond) // let a cadence save happen
		}
		time.Sleep(time.Duration(w.rng.Intn(300)) * time.Millisecond)
	}
	// Final: commit what is there, and read back every path once.
	r.commit(ctx, w)
	e := r.ev(w, "final")
	e.Res = "ok"
	r.h.add(e)
}

// coordinator runs a family's volume-level ops: forks, restores and file API
// writes, at a slow rate.
func (r *runner) coordinator(ctx context.Context, fam *family, wg *sync.WaitGroup) {
	defer wg.Done()
	rng := rand.New(rand.NewSource(r.cfg.Seed + 7777 + int64(fam.idx)))
	n := 0
	for !r.done.Load() && ctx.Err() == nil {
		time.Sleep(time.Duration(40+rng.Intn(80)) * time.Second)
		if r.done.Load() {
			break
		}
		at := fam.pickHead(rng)
		switch x := rng.Float64(); {
		case x < 0.35 && at != "":
			n++
			e := &Ev{Fam: fam.idx, W: -1, Vol: fam.vol.ID, Op: "fork", T0: time.Now(), Target: at}
			v, err := r.a.fork(ctx, fam.vol.ID, at, fmt.Sprintf("%s-f%d-fork%d", r.cfg.Prefix, fam.idx, n))
			e.Res, e.Err = resOf(err)
			e.NewVol, e.Commit = v.ID, v.Head
			r.h.add(e)
			r.count("fork." + e.Res)
			if v.ID != "" {
				r.vols.Store(v.ID, "fork")
			}
		case x < 0.55 && at != "":
			e := &Ev{Fam: fam.idx, W: -1, Vol: fam.vol.ID, Op: "restore", T0: time.Now(), Target: at}
			c, err := r.a.restore(ctx, fam.vol.ID, at)
			e.Res, e.Err = resOf(err)
			e.Commit = c.ID
			r.h.add(e)
			r.count("restore." + e.Res)
			fam.noteHead(c.ID)
		default:
			n++
			tok := fmt.Sprintf("%s.%d.api.%d", r.cfg.Prefix, fam.idx, n)
			size := sizeFor(rng, tok)
			p := r.pathFor(rng)
			e := &Ev{Fam: fam.idx, W: -1, Vol: fam.vol.ID, Op: "api-write", T0: time.Now(), Path: p, Tok: tok, Size: size}
			c, err := r.a.volPut(ctx, fam.vol.ID, p, gen(tok, size))
			e.Res, e.Err = resOf(err)
			e.Commit, e.Head, e.Outcome = c.CommitID, c.Head, c.Outcome
			r.h.add(e)
			r.count("api-write." + e.Res)
			fam.noteHead(c.Head)
		}
	}
}

func (r *runner) faulter(ctx context.Context, wg *sync.WaitGroup) {
	defer wg.Done()
	if len(r.cfg.Faults) == 0 {
		return
	}
	rng := rand.New(rand.NewSource(r.cfg.Seed + 99))
	if r.cfg.FaultGate != "" {
		log.Printf("faults wait for %s", r.cfg.FaultGate)
		for !r.done.Load() {
			if _, err := os.Stat(r.cfg.FaultGate); err == nil {
				break
			}
			time.Sleep(5 * time.Second)
		}
		r.h.add(&Ev{W: -2, Op: "faults-on", T0: time.Now(), Res: "ok"})
		log.Printf("faults on")
	}
	i := 0
	for !r.done.Load() && ctx.Err() == nil {
		wait := r.cfg.FaultEvery/2 + time.Duration(rng.Int63n(int64(r.cfg.FaultEvery)))
		for t := time.Duration(0); t < wait && !r.done.Load(); t += time.Second {
			time.Sleep(time.Second)
		}
		if r.done.Load() {
			break
		}
		kind := r.cfg.Faults[i%len(r.cfg.Faults)]
		i++
		host := r.cfg.FaultHosts[rng.Intn(len(r.cfg.FaultHosts))]
		secs := 0
		switch kind {
		case "l2-restart", "l2-kill":
			host = "jang" // the rig's L2 node
		case "s3-block":
			secs = 30 + rng.Intn(150)
		case "cp-block":
			secs = 20 + rng.Intn(70)
		case "stop-vold":
			secs = 5 + rng.Intn(10)
		}
		e := &Ev{W: -2, Op: "fault", T0: time.Now(), Host: host, Note: kind}
		log.Printf("fault %s on %s (%ds)", kind, host, secs)
		out, err := runFault(ctx, host, kind, secs, r.cfg.CPAddr)
		e.Res, e.Err = resOf(err)
		if err != nil {
			e.Res = "unknown"
		}
		e.Target = trunc(out, 400)
		r.h.add(e)
		r.count("fault." + kind)
		log.Printf("fault %s on %s done: %s", kind, host, trunc(strings.ReplaceAll(out, "\n", " | "), 200))
	}
}

func runMain(ctx context.Context, a *api, cfg runCfg) error {
	if err := os.MkdirAll(cfg.Out, 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(cfg.Out, "history.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	r := &runner{cfg: cfg, a: a, h: &history{f: f}}
	if err := r.setup(ctx); err != nil {
		r.writeMeta(time.Now()) // what was made, for cleanup
		return err
	}
	var wg sync.WaitGroup
	for _, w := range r.ws {
		wg.Add(1)
		go r.writerLoop(ctx, w, &wg)
	}
	var side sync.WaitGroup
	for _, fam := range r.fams {
		side.Add(1)
		go r.coordinator(ctx, fam, &side)
	}
	side.Add(1)
	go r.faulter(ctx, &side)
	start := time.Now()
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for time.Since(start) < cfg.Duration && ctx.Err() == nil {
		select {
		case <-tick.C:
			var parts []string
			r.stats.Range(func(k, v any) bool {
				parts = append(parts, fmt.Sprintf("%s=%d", k, v.(*atomic.Int64).Load()))
				return true
			})
			sort.Strings(parts)
			log.Printf("[%s] ops=%d %s", time.Since(start).Round(time.Second), r.h.n.Load(), strings.Join(parts, " "))
		case <-ctx.Done():
		}
	}
	log.Printf("stopping workload")
	r.done.Store(true)
	side.Wait()
	wg.Wait()
	return r.writeMeta(start)
}

// writeMeta records the run's volumes and sandboxes (run.json).
func (r *runner) writeMeta(start time.Time) error {
	var vols []string
	r.vols.Range(func(k, _ any) bool { vols = append(vols, k.(string)); return true })
	sort.Strings(vols)
	sbxs := []string{}
	for _, w := range r.ws {
		sbxs = append(sbxs, w.sbx)
	}
	meta := map[string]any{"volumes": vols, "sandboxes": sbxs, "start": start, "end": time.Now(), "prefix": r.cfg.Prefix, "ops": r.h.n.Load()}
	b, _ := json.MarshalIndent(meta, "", "  ")
	return os.WriteFile(filepath.Join(r.cfg.Out, "run.json"), b, 0o644)
}

// fileGone reports whether a 404 from the sandbox file API means the file is
// not there. While the host agent restarts the API answers 404 not_found
// for a connection it could not make ("Unable to connect"): that says
// nothing about the file, and is an unknown outcome.
func fileGone(ae *apiErr) bool {
	return ae.Status == 404 && !strings.Contains(ae.Body, "Unable to connect")
}
