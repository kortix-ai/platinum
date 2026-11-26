package main

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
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

// A streamed full index hands its commit each regular file once, however many
// links name it (the planner takes each inode once), and charges what it keeps
// to the walk's hold as it goes: 65k links of a 25k-extent file kept a copy of
// the list per link, 39 GB in vold. A large list is kept once even when the
// guest-written nlink says 1.
func TestStreamedIndexKeepsAHardLinkedFileOnce(t *testing.T) {
	ext := make([]volimg.Extent, 25_000)
	for i := range ext {
		ext[i] = volimg.Extent{FileOff: uint64(i) << 12, ImageOff: uint64(2*i) << 12, Len: 4096}
	}
	for _, nlink := range []uint32{65_000, 1} {
		ctx, release, err := volimg.WithCommitHold(context.Background(), time.Now(), 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		files := volStreamFiles{ctx: ctx, seen: map[uint64]bool{}}
		for i := 0; i < 1000; i++ {
			e := &volimg.Entry{Path: fmt.Sprintf("d%d/link", i), Type: volimg.TypeFile, Ino: 12, Nlink: nlink, Extents: ext}
			if err := files.add(e); err != nil {
				t.Fatal(err)
			}
		}
		small := &volimg.Entry{Path: "small", Type: volimg.TypeFile, Ino: 13, Nlink: 1, Extents: ext[:1]}
		if err := files.add(small); err != nil {
			t.Fatal(err)
		}
		if err := files.add(&volimg.Entry{Path: "dir", Type: volimg.TypeDir, Ino: 14, Nlink: 2}); err != nil {
			t.Fatal(err)
		}
		peak := release()
		if len(files.files) != 2 || files.files[0].Ino != 12 || len(files.files[0].Extents) != len(ext) || files.files[1].Ino != 13 {
			t.Fatalf("nlink %d: kept %d files, want the linked one once and the small one", nlink, len(files.files))
		}
		r := vold.IndexResult{Files: files.files}
		if want := volKeptBytes(r) - int64(len(r.Root)); peak != want {
			t.Fatalf("nlink %d: the walk's hold peaked at %d bytes, want what the files keep (%d)", nlink, peak, want)
		}
	}
}
