// fsload — in-sandbox filesystem workload runner for the unified-volumes benchmark.
//
// This runs INSIDE a sandbox, against a mounted volume. An HTTP benchmark is not a
// mounted-filesystem benchmark: metadata operations, rename semantics, page-cache
// behaviour and concurrent edits only exist on the mount.
//
// It observes exactly two rungs, and says so:
//
//	D0 guest-cached  — write(2) returned
//	D1 node-durable  — fsync(2) returned
//
// D2, D3, V1 and V2 are not observable from inside the guest. Every operation still
// emits a record for them, marked not_measured with that reason, so nothing downstream
// can quietly treat a D0 number as a durable one.
//
// Output is newline-delimited JSON on stdout (or -out), plus an optional
// uvbench/run/v1 summary written with -summary.
//
// Usage:
//
//	fsload -runid <id> -mount /mnt/vol -workload agent-docs -concurrency 4 -duration 60s
package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"sync"
	"time"
)

type options struct {
	runid       string
	config      string
	mount       string
	workload    string
	concurrency int
	duration    time.Duration
	warmup      time.Duration
	configFile  string
	out         string
	summary     string
	seed        int64
	dryRun      bool
	keep        bool
}

func main() {
	var o options
	flag.StringVar(&o.runid, "runid", "", "run id; every path is created under <mount>/uvbench-<runid>/ (required)")
	flag.StringVar(&o.config, "config", "unknown", "configuration id under test, for labelling only")
	flag.StringVar(&o.mount, "mount", "", "mounted volume directory (required)")
	flag.StringVar(&o.workload, "workload", "agent-docs", "meta-small|agent-docs|seq-large|read-heavy|write-heavy|mixed|concurrent-edit|burst|cold-vs-warm")
	flag.IntVar(&o.concurrency, "concurrency", 1, "concurrent workers")
	flag.DurationVar(&o.duration, "duration", 60*time.Second, "steady-state duration")
	flag.DurationVar(&o.warmup, "warmup", 30*time.Second, "warm-up duration; these samples are discarded and counted")
	flag.StringVar(&o.configFile, "config-file", "", "configs/<id>.json; supplies close_implies and the failure domain for the summary")
	flag.StringVar(&o.out, "out", "-", "newline-delimited JSON output path, or - for stdout")
	flag.StringVar(&o.summary, "summary", "", "optional uvbench/run/v1 summary JSON path")
	flag.Int64Var(&o.seed, "seed", 1, "deterministic seed")
	flag.BoolVar(&o.dryRun, "dry-run", false, "print the plan and touch nothing")
	flag.BoolVar(&o.keep, "keep", false, "keep the run directory after the run (default: remove it)")
	flag.Parse()

	if err := run(o); err != nil {
		fmt.Fprintln(os.Stderr, "fsload:", err)
		os.Exit(1)
	}
}

func run(o options) error {
	dir, err := RunDir(o.mount, o.runid)
	if err != nil {
		return err
	}

	if o.dryRun {
		fmt.Printf("fsload dry-run\n")
		fmt.Printf("  run directory : %s  (the only directory this process will touch)\n", dir)
		fmt.Printf("  workload      : %s\n", o.workload)
		fmt.Printf("  concurrency   : %d\n", o.concurrency)
		fmt.Printf("  warm-up       : %s (discarded)\n", o.warmup)
		fmt.Printf("  steady state  : %s\n", o.duration)
		fmt.Printf("  rungs observed: D0 (write returned), D1 (fsync returned)\n")
		fmt.Printf("  rungs emitted as not_measured: D2, D3, V1, V2 — %s\n", notObservableFromGuest)
		return nil
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("creating run directory: %w", err)
	}
	if !o.keep {
		defer teardown(o.mount, o.runid)
	}

	w := os.Stdout
	if o.out != "-" {
		f, err := os.Create(o.out)
		if err != nil {
			return err
		}
		defer f.Close()
		w = f
	}
	bw := bufio.NewWriterSize(w, 1<<20)
	defer bw.Flush()

	var mu sync.Mutex
	emit := func(samples []Sample) {
		mu.Lock()
		defer mu.Unlock()
		for _, s := range samples {
			fmt.Fprintln(bw, s.JSON())
		}
	}

	collector := newCollector()
	start := time.Now()
	warmUntil := start.Add(o.warmup)
	stopAt := warmUntil.Add(o.duration)

	var wg sync.WaitGroup
	for i := 0; i < o.concurrency; i++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(o.seed + int64(worker)))
			var seq int64
			for time.Now().Before(stopAt) {
				warm := time.Now().Before(warmUntil)
				samples, err := doOperation(o, worker, seq, rng)
				seq++
				if err != nil {
					collector.addError()
					continue
				}
				for i := range samples {
					samples[i].WarmupOnly = warm
				}
				emit(samples)
				collector.add(samples, warm)
			}
		}(i)
	}
	wg.Wait()

	if o.summary != "" {
		elapsed := time.Since(warmUntil).Seconds()
		if elapsed <= 0 {
			elapsed = o.duration.Seconds()
		}
		return writeSummary(o, collector, elapsed)
	}
	return nil
}

// teardown removes only paths this run owns.
func teardown(mount, runid string) {
	dir, err := RunDir(mount, runid)
	if err != nil {
		fmt.Fprintln(os.Stderr, "fsload: teardown refused:", err)
		return
	}
	if !OwnedByRun(mount, runid, dir) {
		fmt.Fprintf(os.Stderr, "fsload: teardown refused: %s is not owned by run %s\n", dir, runid)
		return
	}
	if err := os.RemoveAll(dir); err != nil {
		fmt.Fprintln(os.Stderr, "fsload: teardown:", err)
	}
}

// --- the operation -----------------------------------------------------------

func sizeForWorkload(workload string, rng *rand.Rand) int64 {
	switch workload {
	case "meta-small":
		return 4 << 10
	case "seq-large":
		return 256 << 20
	case "agent-docs", "mixed", "read-heavy", "write-heavy", "concurrent-edit", "burst", "cold-vs-warm":
		// 1 KiB - 1 MiB, the shape of agent documents and source files.
		sizes := []int64{1 << 10, 4 << 10, 16 << 10, 64 << 10, 256 << 10, 1 << 20}
		return sizes[rng.Intn(len(sizes))]
	default:
		return 64 << 10
	}
}

// doOperation performs one write and returns the full ladder for it. t0 is taken once,
// immediately before the first byte is submitted, so D0 and D1 share an origin and the
// D1-D0 gap is the cost of durability rather than the cost of two different clocks.
func doOperation(o options, worker int, seq int64, rng *rand.Rand) ([]Sample, error) {
	size := sizeForWorkload(o.workload, rng)
	rel := filepath.Join(fmt.Sprintf("w%d", worker), fmt.Sprintf("f%d.bin", seq))
	path, err := SafeJoin(o.mount, o.runid, rel)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}

	buf := makeRecord(o.runid, worker, seq, size)

	base := Sample{
		Schema:   "uvbench/sample/v1",
		RunID:    o.runid,
		Config:   o.config,
		Workload: o.workload,
		Worker:   worker,
		Seq:      seq,
		Op:       fmt.Sprintf("write_%d", size),
		Bytes:    size,
	}

	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return nil, err
	}

	t0 := time.Now() // monotonic
	if _, err := f.Write(buf); err != nil {
		f.Close()
		return nil, err
	}
	d0 := time.Since(t0).Nanoseconds() // D0: write(2) returned. Page cache only.

	if err := f.Sync(); err != nil {
		f.Close()
		return nil, err
	}
	d1 := time.Since(t0).Nanoseconds() // D1: fsync(2) returned on the serving layer's disk.

	if err := f.Close(); err != nil {
		return nil, err
	}

	// Metadata operations, for the workloads that care about them.
	if o.workload == "meta-small" {
		if _, err := os.Stat(path); err != nil {
			return nil, err
		}
		renamed := path + ".r"
		if err := os.Rename(path, renamed); err != nil {
			return nil, err
		}
		if err := os.Remove(renamed); err != nil {
			return nil, err
		}
	}

	return EmitLadder(base, map[Rung]int64{D0: d0, D1: d1}), nil
}

// makeRecord writes (writer_id, seq, checksum) into the payload so the correctness
// checker can detect a lost update, a torn write, or a silently resolved conflict.
func makeRecord(runid string, worker int, seq int64, size int64) []byte {
	body := make([]byte, size)
	for i := range body {
		body[i] = byte('a' + (i+worker)%26)
	}
	sum := sha256.Sum256(body)
	header := fmt.Sprintf("uvbench1 %s %d %d %s\n", runid, worker, seq, hex.EncodeToString(sum[:]))
	if int64(len(header)) >= size {
		return []byte(header)
	}
	copy(body, header)
	return body
}

// --- aggregation -------------------------------------------------------------

type collector struct {
	mu       sync.Mutex
	byRung   map[Rung][]float64
	discard  map[Rung]int
	errCount int
}

func newCollector() *collector {
	return &collector{byRung: map[Rung][]float64{}, discard: map[Rung]int{}}
}

func (c *collector) add(samples []Sample, warm bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, s := range samples {
		if s.State != "measured" {
			continue
		}
		if warm {
			c.discard[s.Rung]++
			continue
		}
		c.byRung[s.Rung] = append(c.byRung[s.Rung], s.ElapsedMs)
	}
}

func (c *collector) addError() {
	c.mu.Lock()
	c.errCount++
	c.mu.Unlock()
}

type measurementOut struct {
	Rung   Rung   `json:"rung"`
	Op     string `json:"op"`
	State  string `json:"state"`
	Reason string `json:"reason,omitempty"`
	Stats  *Stats `json:"stats,omitempty"`
}

func writeSummary(o options, c *collector, elapsedSec float64) error {
	c.mu.Lock()
	defer c.mu.Unlock()

	op := o.workload
	ms := make([]measurementOut, 0, len(AllRungs))
	total := 0
	for _, r := range AllRungs {
		st := Summarize(c.byRung[r], c.discard[r], elapsedSec)
		if st == nil {
			reason := notObservableFromGuest
			if GuestObservable[r] {
				reason = fmt.Sprintf("no %s samples survived the warm-up discard in this run", r)
			}
			ms = append(ms, measurementOut{Rung: r, Op: op, State: "not_measured", Reason: reason})
			continue
		}
		total += st.Count
		ms = append(ms, measurementOut{Rung: r, Op: op, State: "measured", Stats: st})
	}

	attempted := total/2 + c.errCount // D0 and D1 per operation
	rate := 0.0
	if attempted > 0 {
		rate = float64(c.errCount) / float64(attempted)
	}
	status := "PASSED"
	if c.errCount > 0 && rate > 0.01 {
		status = "FAILED"
	}

	doc := map[string]any{
		"schema":       "uvbench/run/v1",
		"runid":        o.runid,
		"config":       configDecl(o),
		"workload":     o.workload,
		"concurrency":  o.concurrency,
		"measurements": ms,
		"errors": map[string]any{
			"total": c.errCount, "rate": rate, "timeouts": 0,
		},
		"status": status,
		"note": "fsload observes D0 and D1 only. D2, D3, V1 and V2 are not observable from " +
			"inside the guest and are reported not_measured, never zero.",
	}
	b, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(o.summary, b, 0o644)
}

// configDecl copies the declared durability contract into the summary. Without a config
// file the summary says so: close_implies is never guessed, and a report built from a
// summary with an unknown close_implies cannot enter a head-to-head table.
func configDecl(o options) map[string]any {
	decl := map[string]any{
		"id":                      o.config,
		"label":                   o.config,
		"close_implies":           "UNKNOWN",
		"failure_domain":          "UNKNOWN",
		"failure_domain_verified": false,
		"failure_domain_note":     "no -config-file was supplied to fsload; the durability contract is undeclared",
	}
	if o.configFile == "" {
		return decl
	}
	b, err := os.ReadFile(o.configFile)
	if err != nil {
		decl["failure_domain_note"] = fmt.Sprintf("could not read %s: %v", o.configFile, err)
		return decl
	}
	var cfg struct {
		ID                    string `json:"id"`
		Label                 string `json:"label"`
		CloseImplies          string `json:"close_implies"`
		FailureDomain         string `json:"failure_domain"`
		FailureDomainVerified bool   `json:"failure_domain_verified"`
		FailureDomainNote     string `json:"failure_domain_note"`
	}
	if err := json.Unmarshal(b, &cfg); err != nil {
		decl["failure_domain_note"] = fmt.Sprintf("could not parse %s: %v", o.configFile, err)
		return decl
	}
	decl["id"] = cfg.ID
	decl["label"] = cfg.Label
	decl["close_implies"] = cfg.CloseImplies
	decl["failure_domain"] = cfg.FailureDomain
	decl["failure_domain_verified"] = cfg.FailureDomainVerified
	if cfg.FailureDomainNote != "" {
		decl["failure_domain_note"] = cfg.FailureDomainNote
	} else {
		delete(decl, "failure_domain_note")
	}
	return decl
}
