package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
)

// Rung is one step on the durability ladder.
type Rung string

const (
	D0 Rung = "D0" // guest-cached: write(2) returned
	D1 Rung = "D1" // node-durable: fsync(2) returned
	D2 Rung = "D2" // replica-durable: N independent failure domains
	D3 Rung = "D3" // s3-durable
	V1 Rung = "V1" // visible-cross-sandbox
	V2 Rung = "V2" // visible-api
)

// AllRungs is the full ladder, in order.
var AllRungs = []Rung{D0, D1, D2, D3, V1, V2}

// GuestObservable is exactly what a process inside the sandbox can time for itself.
// Everything else has to be observed from outside, and is emitted as not_measured with
// a reason rather than left out or defaulted to zero.
var GuestObservable = map[Rung]bool{D0: true, D1: true}

const notObservableFromGuest = "not observable from inside the guest; measured by k6/collect from outside"

// Sample is one newline-delimited JSON record.
type Sample struct {
	Schema     string  `json:"schema"`
	RunID      string  `json:"runid"`
	Config     string  `json:"config"`
	Workload   string  `json:"workload"`
	Worker     int     `json:"worker"`
	Seq        int64   `json:"seq"`
	Op         string  `json:"op"`
	Bytes      int64   `json:"bytes"`
	Rung       Rung    `json:"rung"`
	State      string  `json:"state"` // measured | unavailable | not_measured
	ElapsedMs  float64 `json:"elapsed_ms,omitempty"`
	MonoNs     int64   `json:"mono_ns,omitempty"`
	Reason     string  `json:"reason,omitempty"`
	WarmupOnly bool    `json:"warmup,omitempty"`
}

// NotMeasured builds the record for a rung this process cannot see. It carries no
// elapsed time at all: a rung with no observation must never arrive in the report as 0.
func NotMeasured(base Sample, r Rung, reason string) Sample {
	s := base
	s.Rung = r
	s.State = "not_measured"
	s.ElapsedMs = 0
	s.MonoNs = 0
	s.Reason = reason
	return s
}

// Measured builds the record for an observed rung.
func Measured(base Sample, r Rung, ns int64) Sample {
	s := base
	s.Rung = r
	s.State = "measured"
	s.MonoNs = ns
	s.ElapsedMs = float64(ns) / 1e6
	s.Reason = ""
	return s
}

// EmitLadder returns one record per rung for a single operation: the rungs this process
// observed, and an explicit not_measured record for every rung it did not.
func EmitLadder(base Sample, observed map[Rung]int64) []Sample {
	out := make([]Sample, 0, len(AllRungs))
	for _, r := range AllRungs {
		if ns, ok := observed[r]; ok {
			out = append(out, Measured(base, r, ns))
			continue
		}
		reason := notObservableFromGuest
		if GuestObservable[r] {
			reason = fmt.Sprintf("rung %s is observable here but was not observed for this operation", r)
		}
		out = append(out, NotMeasured(base, r, reason))
	}
	return out
}

func (s Sample) JSON() string {
	b, _ := json.Marshal(s)
	return string(b)
}

// --- prefix safety -----------------------------------------------------------

// ErrOutsideRunDir is returned for any path that would leave the run's own directory.
var ErrOutsideRunDir = errors.New("path is outside this run's directory")

// RunDir is the only directory this process may create, write, or delete inside.
func RunDir(mount, runid string) (string, error) {
	if runid == "" {
		return "", errors.New("runid is required: an unnamed run cannot be torn down safely")
	}
	if !validRunID(runid) {
		return "", fmt.Errorf("runid %q must match ^[a-z0-9][a-z0-9-]{2,40}$", runid)
	}
	if mount == "" {
		return "", errors.New("mount is required")
	}
	return filepath.Join(filepath.Clean(mount), "uvbench-"+runid), nil
}

func validRunID(s string) bool {
	if len(s) < 3 || len(s) > 41 {
		return false
	}
	for i, c := range s {
		ok := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || (c == '-' && i > 0)
		if !ok {
			return false
		}
	}
	return true
}

// SafeJoin resolves rel inside the run directory and refuses anything that escapes it.
// Teardown and every write go through this function; there is no other path builder.
func SafeJoin(mount, runid, rel string) (string, error) {
	dir, err := RunDir(mount, runid)
	if err != nil {
		return "", err
	}
	// An absolute rel would be silently reinterpreted as relative by filepath.Join.
	// Refuse it rather than rewrite it: the caller meant something else.
	if filepath.IsAbs(rel) {
		return "", fmt.Errorf("%w: %s is absolute", ErrOutsideRunDir, rel)
	}
	joined := filepath.Clean(filepath.Join(dir, rel))
	if joined != dir && !strings.HasPrefix(joined, dir+string(filepath.Separator)) {
		return "", fmt.Errorf("%w: %s", ErrOutsideRunDir, rel)
	}
	return joined, nil
}

// OwnedByRun reports whether an absolute path belongs to this run. Teardown deletes
// nothing this returns false for.
func OwnedByRun(mount, runid, abs string) bool {
	dir, err := RunDir(mount, runid)
	if err != nil {
		return false
	}
	abs = filepath.Clean(abs)
	return abs == dir || strings.HasPrefix(abs, dir+string(filepath.Separator))
}

// --- statistics --------------------------------------------------------------

// Stats is the aggregate the report consumes.
type Stats struct {
	Count           int     `json:"count"`
	DiscardedWarmup int     `json:"discarded_warmup"`
	P50Ms           float64 `json:"p50_ms"`
	P95Ms           float64 `json:"p95_ms"`
	P99Ms           float64 `json:"p99_ms"`
	MaxMs           float64 `json:"max_ms"`
	ThroughputOpsS  float64 `json:"throughput_ops_s,omitempty"`
}

// Percentile uses nearest-rank on a sorted copy. No interpolation: an interpolated
// percentile is a number that was never observed.
func Percentile(sorted []float64, p float64) float64 {
	if len(sorted) == 0 {
		return 0
	}
	rank := int(float64(len(sorted))*p/100.0 + 0.5)
	if rank < 1 {
		rank = 1
	}
	if rank > len(sorted) {
		rank = len(sorted)
	}
	return sorted[rank-1]
}

// Summarize returns nil when there is nothing to summarize. A caller must render that
// as not_measured; it must not substitute a zeroed Stats.
func Summarize(samples []float64, discarded int, elapsedSec float64) *Stats {
	if len(samples) == 0 {
		return nil
	}
	s := append([]float64(nil), samples...)
	sort.Float64s(s)
	st := &Stats{
		Count:           len(s),
		DiscardedWarmup: discarded,
		P50Ms:           Percentile(s, 50),
		P95Ms:           Percentile(s, 95),
		P99Ms:           Percentile(s, 99),
		MaxMs:           s[len(s)-1],
	}
	if elapsedSec > 0 {
		st.ThroughputOpsS = float64(len(s)) / elapsedSec
	}
	return st
}
