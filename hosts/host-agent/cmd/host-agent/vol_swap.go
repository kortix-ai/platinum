package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
	"sync"
	"time"
)

// volGuestSwapCap: the guest agent has swap_files (its swapfiles.go), which
// compares a path and replaces or removes it with nothing in between. An
// agent without it, or a filesystem it cannot do that on, runs volChunkScript
// and volGuardScript: a program's write between the script's compare and its
// mv or rm is lost there.
const volGuestSwapCap = "vol1.swap"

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

// errVolNoSwap: the guest changed nothing, its filesystem lacks what
// swap_files needs (the agent's swapUnsupported).
var errVolNoSwap = errors.New("swap_files: unsupported filesystem")

// volSwapAnswer is what became of one file. again: neither the new version is
// in place nor did the guest change the file, so it is to be tried again.
type volSwapAnswer struct {
	done, again bool
	ctimeNs     int64
}

// volSwapBusyFor is how long a file that a program in the guest has open for
// writing is put off, from the first refusal on. Then the new version goes in
// place all the same, and the program keeps its file as a conflict copy.
var volSwapBusyFor = 5 * time.Second

var (
	volSwapBusyMu    sync.Mutex
	volSwapBusySince = map[string]map[string]time.Time{} // mountID -> path -> first refusal
)

// volSwapBusy reports whether path has been refused for long enough.
func volSwapBusy(mountID, path string) bool {
	volSwapBusyMu.Lock()
	defer volSwapBusyMu.Unlock()
	at, ok := volSwapBusySince[mountID][path]
	return ok && time.Since(at) >= volSwapBusyFor
}

func volSwapNoteBusy(mountID, path string, busy bool) {
	volSwapBusyMu.Lock()
	defer volSwapBusyMu.Unlock()
	m := volSwapBusySince[mountID]
	if _, ok := m[path]; !busy {
		if delete(m, path); len(m) == 0 {
			delete(volSwapBusySince, mountID)
		}
	} else if !ok {
		if m == nil {
			m = map[string]time.Time{}
			volSwapBusySince[mountID] = m
		}
		m[path] = time.Now()
	}
}

// swapFiles runs swap_files, a chunk per call.
func (g volGuestFS) swapFiles(ctx context.Context, files []volSwapReq) ([]volSwapAnswer, error) {
	out := make([]volSwapAnswer, 0, len(files))
	for i := 0; i < len(files); i += volSyncChunkFiles {
		part := files[i:min(i+volSyncChunkFiles, len(files))]
		for j := range part {
			part[j].Force = volSwapBusy(g.mountID, part[j].Path)
		}
		// The label the merge gives a conflict copy (volimg.conflictCopyPath).
		label := "conflict " + time.Now().UTC().Format("2006-01-02 1504")
		r, err := g.call(ctx, volGuestFileReq{Op: "swap_files", Swaps: part, Label: label}, nil, 65*time.Second)
		if err != nil {
			// The agent may have ended in the middle of a file: the next
			// sync looks for what it kept (volKeptScript).
			volTempSwept.Delete(g.mountID)
			return nil, err
		}
		if !r.OK && r.Error == errVolNoSwap.Error() && len(out) == 0 {
			return nil, errVolNoSwap
		}
		if !r.OK || len(r.Results) != len(part) {
			return nil, fmt.Errorf("guest swap: %d answers for %d: %s", len(r.Results), len(part), r.Error)
		}
		for j, line := range r.Results {
			tag, rest, _ := strings.Cut(line, " ")
			a := volSwapAnswer{done: tag == "OK" || tag == "DEL"}
			a.again = !a.done && tag != "KEPT"
			if tag == "OK" {
				ct, _, _ := strings.Cut(rest, " ")
				a.ctimeNs, _ = strconv.ParseInt(ct, 10, 64)
			}
			volSwapNoteBusy(g.mountID, part[j].Path, tag == "BUSY")
			if tag == "ERR" || strings.Contains(rest, "COPY ") {
				log.Printf("[host-agent] %s: swap %s: %s", g.sandboxID, part[j].Path, line)
			}
			out = append(out, a)
		}
	}
	return out, nil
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
