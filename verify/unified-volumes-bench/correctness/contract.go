package main

import (
	"fmt"
	"sort"
)

// Contract is the DOCUMENTED behaviour of a configuration. The checker asserts against
// this, not against "did anything crash". A run that crashed nothing and proved nothing
// is not a pass.
type Contract struct {
	ConfigID string `json:"config_id"`
	// DocRef points at the documentation this contract was copied from, so a divergence
	// can be settled as either a bug or a documentation error.
	DocRef string `json:"doc_ref"`
	// MaxStalenessMs is the documented window within which a write must become visible
	// to another reader. A read older than this is a contract violation, not "eventual".
	MaxStalenessMs int `json:"max_staleness_ms"`
	// LostWritesAllowed and TornReadsAllowed are 0 in every contract worth shipping.
	// They exist so a configuration that documents data loss must say so out loud.
	LostWritesAllowed int `json:"lost_writes_allowed"`
	TornReadsAllowed  int `json:"torn_reads_allowed"`
	// ConcurrentWriters is "one-writer" or "multi-writer".
	ConcurrentWriters string `json:"concurrent_writers"`
	// AtomicRename, FileLocking and HardLinks are documented capabilities. A run that
	// finds one working where the docs say it is unsupported is reported as
	// undocumented behaviour: silently relying on it is how the next outage starts.
	AtomicRename bool `json:"atomic_rename"`
	FileLocking  bool `json:"file_locking"`
	HardLinks    bool `json:"hard_links"`
}

// Counts is what the verifier observed.
type Counts struct {
	OpsWritten                int `json:"ops_written"`
	OpsAcknowledged           int `json:"ops_acknowledged"`
	OpsVerified               int `json:"ops_verified"`
	LostWrites                int `json:"lost_writes"`
	StaleReadsBeyondContract  int `json:"stale_reads_beyond_contract"`
	TornOrPartial             int `json:"torn_or_partial"`
	DuplicateOps              int `json:"duplicate_ops"`
	SilentlyResolvedConflicts int `json:"silently_resolved_conflicts"`
	// Observed capabilities, as actually exercised during the run.
	ObservedAtomicRename *bool `json:"observed_atomic_rename,omitempty"`
	ObservedFileLocking  *bool `json:"observed_file_locking,omitempty"`
	MaxObservedStaleMs   int   `json:"max_observed_stale_ms"`
}

// Severity of a divergence.
type Severity string

const (
	SevFail Severity = "FAIL" // the documented contract was broken
	SevWarn Severity = "WARN" // behaviour diverges from the docs without losing data
)

// Violation is one divergence between the documented contract and the run.
type Violation struct {
	Severity Severity `json:"severity"`
	Code     string   `json:"code"`
	Detail   string   `json:"detail"`
	DocRef   string   `json:"doc_ref"`
}

// Assert compares what was observed against what is documented, in both directions.
// It returns the violations sorted by severity; an empty slice is the only pass.
func Assert(c Contract, o Counts) []Violation {
	var v []Violation
	add := func(s Severity, code, detail string) {
		v = append(v, Violation{Severity: s, Code: code, Detail: detail, DocRef: c.DocRef})
	}

	// "No crashes" is not a pass. A run that verified nothing proved nothing.
	if o.OpsVerified == 0 {
		add(SevFail, "nothing_verified",
			fmt.Sprintf("the checker verified 0 operations (%d written, %d acknowledged); "+
				"a run that read nothing back cannot pass", o.OpsWritten, o.OpsAcknowledged))
	}

	// An acknowledged write that is not readable back is lost, whatever the rung.
	if o.LostWrites > c.LostWritesAllowed {
		add(SevFail, "lost_writes",
			fmt.Sprintf("%d acknowledged writes were not readable back; the contract allows %d",
				o.LostWrites, c.LostWritesAllowed))
	}
	if o.TornOrPartial > c.TornReadsAllowed {
		add(SevFail, "torn_or_partial",
			fmt.Sprintf("%d reads returned content whose checksum did not match its own header; the contract allows %d",
				o.TornOrPartial, c.TornReadsAllowed))
	}
	if o.StaleReadsBeyondContract > 0 {
		add(SevFail, "stale_beyond_contract",
			fmt.Sprintf("%d reads were stale past the documented %d ms window (worst observed %d ms)",
				o.StaleReadsBeyondContract, c.MaxStalenessMs, o.MaxObservedStaleMs))
	}
	if o.DuplicateOps > 0 {
		add(SevFail, "duplicate_ops",
			fmt.Sprintf("%d operations were applied more than once", o.DuplicateOps))
	}

	// The silent divergence this checker exists for: concurrent writers on a
	// one-writer configuration that neither errors nor preserves both writes.
	if o.SilentlyResolvedConflicts > 0 {
		if c.ConcurrentWriters == "one-writer" {
			add(SevFail, "silent_conflict_resolution",
				fmt.Sprintf("%d conflicts were resolved silently on a configuration documented as %s: "+
					"a write was discarded and no writer was told", o.SilentlyResolvedConflicts, c.ConcurrentWriters))
		} else {
			add(SevFail, "silent_conflict_resolution",
				fmt.Sprintf("%d conflicts were resolved silently on a multi-writer configuration: "+
					"both writes should survive or one writer should have been told", o.SilentlyResolvedConflicts))
		}
	}

	// Divergence the other way: behaviour the docs deny. Not data loss, but code will
	// come to depend on it, so it is reported rather than swallowed.
	if o.ObservedAtomicRename != nil && *o.ObservedAtomicRename && !c.AtomicRename {
		add(SevWarn, "undocumented_atomic_rename",
			"rename behaved atomically although the documentation says atomic rename is not supported")
	}
	if o.ObservedAtomicRename != nil && !*o.ObservedAtomicRename && c.AtomicRename {
		add(SevFail, "missing_atomic_rename",
			"rename was not atomic although the documentation says it is supported")
	}
	if o.ObservedFileLocking != nil && *o.ObservedFileLocking && !c.FileLocking {
		add(SevWarn, "undocumented_file_locking",
			"advisory locking appeared to work although the documentation says locking is not supported")
	}
	if o.ObservedFileLocking != nil && !*o.ObservedFileLocking && c.FileLocking {
		add(SevFail, "missing_file_locking",
			"advisory locking did not work although the documentation says it is supported")
	}

	sort.SliceStable(v, func(i, j int) bool { return v[i].Severity == SevFail && v[j].Severity != SevFail })
	return v
}

// Passed reports whether the run may be called a pass. A WARN does not fail the run,
// but it is always printed.
func Passed(v []Violation) bool {
	for _, x := range v {
		if x.Severity == SevFail {
			return false
		}
	}
	return true
}
