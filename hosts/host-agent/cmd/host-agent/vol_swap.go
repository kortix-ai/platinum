package main

import (
	"context"
	"fmt"
	"log"
	"strconv"
	"strings"
	"sync"
	"time"
)

// volGuestSwapCap: the guest agent has swap_files (its swapfiles.go), which
// compares a path and replaces or removes it with nothing lost in between.
// An agent without it runs volChunkScript and volGuardScript: a program's
// write between the script's compare and its mv or rm is lost there.
const volGuestSwapCap = "vol1.swap"

// volSwapTimeout is how long one call may take: well inside a change-log
// batch's hold of the commits (volLogHoldLease). The agent starts no more
// files after a second. A call is not cut short, for its answer says what the
// guest has now.
const volSwapTimeout = 5 * time.Second

type volSwapStamp struct {
	Size    int64  `json:"size"`
	Ino     uint64 `json:"ino"`
	MtimeNs int64  `json:"mtime_ns"`
	CtimeNs int64  `json:"ctime_ns,omitempty"`
}

type volSwapReq struct {
	Path   string        `json:"path"`
	Tmp    string        `json:"tmp,omitempty"`
	Staged *volSwapStamp `json:"staged,omitempty"` // what the host staged at Tmp
	Del    bool          `json:"del,omitempty"`
	Expect *volSwapStamp `json:"expect,omitempty"` // nil: no file is there
	Force  bool          `json:"force,omitempty"`
	Kept   bool          `json:"kept,omitempty"` // Path is a name an unfinished call left (volTempSweepScript)
}

// volSwapExpect reads the stat line a step expects (volLocal.guard). One
// that says nothing gives a stamp no file has, so the guest's file stays.
func volSwapExpect(line string) *volSwapStamp {
	if line == "MISSING" {
		return nil
	}
	l := volParseLocal(line)
	return &volSwapStamp{Size: l.size, Ino: l.ino, MtimeNs: l.mtimeNs, CtimeNs: l.ctimeNs}
}

// volSwapAnswer is what became of one file. again: neither the new version is
// in place nor did the guest change the file, so it is to be tried again.
type volSwapAnswer struct {
	done, again bool
	ctimeNs     int64 // of the copy in place; volSwapTouched: the guest's by now
}

// volSwapTouched is a ctime no file has: a record with it matches none, so
// the next commit takes the file as the guest's own.
const volSwapTouched = 1

// A file that a program has open for writing is put off for volSwapBusyFor,
// from the first refusal on. Then the new version goes in place all the same,
// and the program keeps its file as a conflict copy. One that fails is tried
// volSwapTries times. Then it counts as kept, as one the script could not
// replace does: the mount's next sync tries it once more.
var volSwapBusyFor = 5 * time.Second

const volSwapTries = 3

type volSwapState struct {
	busySince time.Time
	failed    int
}

var (
	volSwapMu     sync.Mutex
	volSwapStates = map[string]map[string]volSwapState{} // mountID -> path, while not in place
)

// volSwapNote sets what is known of a path; the zero state forgets it.
func volSwapNote(mountID, path string, st volSwapState) {
	volSwapMu.Lock()
	defer volSwapMu.Unlock()
	m := volSwapStates[mountID]
	if st == (volSwapState{}) {
		if delete(m, path); len(m) == 0 {
			delete(volSwapStates, mountID)
		}
		return
	}
	if m == nil {
		m = map[string]volSwapState{}
		volSwapStates[mountID] = m
	}
	m[path] = st
}

func volSwapStateOf(mountID, path string) volSwapState {
	volSwapMu.Lock()
	defer volSwapMu.Unlock()
	return volSwapStates[mountID][path]
}

// swapFiles runs swap_files, a chunk per call.
func (g volGuestFS) swapFiles(ctx context.Context, files []volSwapReq) ([]volSwapAnswer, error) {
	out := make([]volSwapAnswer, 0, len(files))
	for i := 0; i < len(files); i += volSyncChunkFiles {
		part := files[i:min(i+volSyncChunkFiles, len(files))]
		for j := range part {
			at := volSwapStateOf(g.mountID, part[j].Path).busySince
			part[j].Force = !at.IsZero() && time.Since(at) >= volSwapBusyFor
		}
		// The label the merge gives a conflict copy (volimg.conflictCopyPath).
		label := "conflict " + time.Now().UTC().Format("2006-01-02 1504")
		r, err := g.call(ctx, volGuestFileReq{Op: "swap_files", Swaps: part, Label: label}, nil, volSwapTimeout)
		if err != nil {
			// The agent may have ended half way: the next sync looks for
			// what it left (volSweepTempsDue).
			volTempSwept.Delete(g.mountID)
			return nil, err
		}
		if !r.OK || len(r.Results) != len(part) {
			return nil, fmt.Errorf("guest swap: %d answers for %d: %s", len(r.Results), len(part), r.Error)
		}
		for j, line := range r.Results {
			out = append(out, g.swapAnswer(part[j].Path, line))
		}
	}
	return out, nil
}

// swapAnswer reads the agent's line for a file.
func (g volGuestFS) swapAnswer(path, line string) (a volSwapAnswer) {
	st := volSwapStateOf(g.mountID, path)
	tag, rest, _ := strings.Cut(line, " ")
	logged := strings.Contains(line, "COPY ")
	switch tag {
	case "OK":
		ct, _, _ := strings.Cut(rest, " ")
		if a.ctimeNs, _ = strconv.ParseInt(ct, 10, 64); a.ctimeNs == 0 {
			a.ctimeNs = volSwapTouched
		}
		a.done, st = true, volSwapState{}
	case "DEL", "COPY":
		a.done, st = true, volSwapState{}
	case "KEPT":
		st = volSwapState{}
	case "AGAIN":
		a.again = true
	case "BUSY":
		if a.again = true; st.busySince.IsZero() {
			st.busySince = time.Now()
		}
	default:
		st.failed++
		a.again, logged = st.failed < volSwapTries, st.failed <= volSwapTries
	}
	volSwapNote(g.mountID, path, st)
	if logged {
		log.Printf("[host-agent] %s: swap %s: %s", g.sandboxID, path, line)
	}
	return a
}

// swapChunk is renameChunk through swap_files.
func (g volGuestFS) swapChunk(ctx context.Context, ops []volChunkOp) ([]volSwapAnswer, error) {
	files := make([]volSwapReq, len(ops))
	for k, o := range ops {
		files[k] = volSwapReq{Path: o.path, Tmp: o.tmp, Staged: volSwapExpect(o.id), Expect: volSwapExpect(o.expect)}
	}
	return g.swapFiles(ctx, files)
}

// swapDels is guarded, for removals, through swap_files.
func (g volGuestFS) swapDels(ctx context.Context, ops []volGuardOp) ([]volGuardResult, error) {
	files := make([]volSwapReq, len(ops))
	for k, o := range ops {
		files[k] = volSwapReq{Path: g.abs(o.path), Del: true, Expect: volSwapExpect(o.expect)}
		if files[k].Expect == nil {
			files[k].Expect = &volSwapStamp{}
		}
	}
	res, err := g.swapFiles(ctx, files)
	if err != nil {
		return nil, err
	}
	out := make([]volGuardResult, len(res))
	for k, a := range res {
		out[k].done, out[k].again = a.done, a.again
	}
	return out, nil
}
