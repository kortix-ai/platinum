//go:build linux

package vold

import "testing"

// A run of consecutive blocks opens a window that deepens with the run, and
// refills in batches, not a block at a time.
func TestReadaheadWindowGrowsAndRefillsInBatches(t *testing.T) {
	var r readahead
	const nb = 100000
	if from, to, _ := r.note(10, nb); from <= to {
		t.Fatalf("one read opened a window: %d..%d", from, to)
	}
	if from, to, _ := r.note(11, nb); from <= to {
		t.Fatalf("two reads opened a window: %d..%d", from, to)
	}
	from, to, _ := r.note(12, nb)
	if from != 13 || to != 12+raMin {
		t.Fatalf("first window %d..%d, want 13..%d", from, to, 12+raMin)
	}
	scheduled := to
	var maxWin int64
	for b := int64(13); b < 400; b++ {
		from, to, _ := r.note(b, nb)
		if from <= to {
			if from != scheduled+1 {
				t.Fatalf("block %d: refill starts at %d, scheduled up to %d", b, from, scheduled)
			}
			if to-from+1 < 2 {
				t.Fatalf("block %d: refill of %d block(s)", b, to-from+1)
			}
			scheduled = to
		}
		maxWin = max(maxWin, scheduled-b)
	}
	if maxWin != raMax {
		t.Fatalf("window peaked at %d, want %d", maxWin, raMax)
	}
}

// Metadata reads between a tree walk's data blocks do not end its run.
func TestReadaheadSurvivesInterleavedMetadata(t *testing.T) {
	var r readahead
	const nb = 100000
	opened := false
	for b := int64(100); b < 140; b++ {
		r.note(b%16, nb) // metadata block at the front
		if from, to, _ := r.note(b, nb); from <= to {
			opened = true
		}
	}
	if !opened {
		t.Fatal("no readahead opened for a stream with interleaved metadata reads")
	}
}

// A scattered reader never opens a window.
func TestReadaheadIgnoresRandomReads(t *testing.T) {
	var r readahead
	for _, b := range []int64{5000, 12, 9000, 400, 7000, 90, 3000, 60000, 20000} {
		if from, to, _ := r.note(b, 100000); from <= to {
			t.Fatalf("block %d opened a window", b)
		}
	}
}

// Blocks whose batch found no slot are asked for again.
func TestReadaheadUnscheduleReopensTheRest(t *testing.T) {
	var r readahead
	for b := int64(0); b < 3; b++ {
		r.note(b, 1000)
	}
	r.unschedule(2, 5)
	from, to, _ := r.note(3, 1000)
	if from != 5 || to <= from {
		t.Fatalf("after unschedule the next window is %d..%d, want it to start at 5", from, to)
	}
}
