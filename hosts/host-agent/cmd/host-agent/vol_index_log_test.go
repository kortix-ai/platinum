package main

import (
	"errors"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The index stage line is for an index that spent time or was not a plain
// delta; a routine delta is already the commit line's index= field.
func TestIndexStagesPrintOnlyWhatTheCommitLineCannotSay(t *testing.T) {
	routine := volimg.DeltaStats{CandidateInodes: 16, ChangedPaths: 2, RescannedDirs: 2, DirentBlocks: 1}
	if volIndexStagesWorthLogging(true, 32*time.Millisecond, 0, routine, nil) {
		t.Fatal("a routine 32 ms delta printed its stage line")
	}
	for name, ok := range map[string]bool{
		"full index":    volIndexStagesWorthLogging(false, 0, 0, routine, nil),
		"full rescan":   volIndexStagesWorthLogging(true, 0, 0, volimg.DeltaStats{FullRescan: true}, nil),
		"unmapped data": volIndexStagesWorthLogging(true, 0, 0, volimg.DeltaStats{DataUnmapped: true}, nil),
		"data blocks":   volIndexStagesWorthLogging(true, 0, 0, volimg.DeltaStats{DataBlocks: 1}, nil),
		"slow":          volIndexStagesWorthLogging(true, 300*time.Millisecond, 200*time.Millisecond, routine, nil),
		"failed":        volIndexStagesWorthLogging(true, 0, 0, routine, errors.New("x")),
	} {
		if !ok {
			t.Errorf("%s: stage line suppressed", name)
		}
	}
}
