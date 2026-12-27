package main

import (
	"context"
	"fmt"
	"log"
	"path"
	"strconv"
	"strings"
	"time"
)

// volGuestSwapCap: the guest agent has swap_files (its swapfiles.go), which
// compares a path and replaces or removes it with nothing in between. An
// agent without it runs volChunkScript and volGuardScript: a program's write
// between the script's compare and its mv or rm is lost there.
const volGuestSwapCap = "vol1.swap"

type volSwapStamp struct {
	Size    int64  `json:"size"`
	Ino     uint64 `json:"ino"`
	MtimeNs int64  `json:"mtime_ns"`
	CtimeNs int64  `json:"ctime_ns,omitempty"`
}

type volSwapReq struct {
	Path   string        `json:"path"`
	Tmp    string        `json:"tmp"`
	Del    bool          `json:"del,omitempty"`
	Expect *volSwapStamp `json:"expect,omitempty"` // nil: no file is there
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

// swapFiles runs swap_files, a chunk per call. One answer per file: "OK
// <ctime>", "DEL", or the guest's version stayed ("KEPT", "COPY <path>" when
// an earlier one of its own had to move aside, "ERR <why>").
func (g volGuestFS) swapFiles(ctx context.Context, files []volSwapReq) ([]string, error) {
	out := make([]string, 0, len(files))
	for i := 0; i < len(files); i += volSyncChunkFiles {
		part := files[i:min(i+volSyncChunkFiles, len(files))]
		label := "conflict " + time.Now().UTC().Format("2006-01-02 1504")
		r, err := g.call(ctx, volGuestFileReq{Op: "swap_files", Swaps: part, Label: label}, nil, 65*time.Second)
		if err != nil {
			return nil, err
		}
		if !r.OK || len(r.Results) != len(part) {
			return nil, fmt.Errorf("guest swap: %d answers for %d: %s", len(r.Results), len(part), r.Error)
		}
		for j, a := range r.Results {
			if strings.HasPrefix(a, "COPY ") || strings.HasPrefix(a, "ERR ") {
				log.Printf("[host-agent] %s: swap %s: %s", g.sandboxID, part[j].Path, a)
			}
		}
		out = append(out, r.Results...)
	}
	return out, nil
}

// swapChunk is renameChunk through swap_files.
func (g volGuestFS) swapChunk(ctx context.Context, ops []volChunkOp) ([]bool, []int64, error) {
	files := make([]volSwapReq, len(ops))
	for k, o := range ops {
		files[k] = volSwapReq{Path: o.path, Tmp: o.tmp, Expect: volSwapExpect(o.expect)}
	}
	res, err := g.swapFiles(ctx, files)
	if err != nil {
		return nil, nil, err
	}
	ok, ctimes := make([]bool, len(ops)), make([]int64, len(ops))
	for k, a := range res {
		var ct string
		if ct, ok[k] = strings.CutPrefix(a, "OK "); ok[k] {
			ctimes[k], _ = strconv.ParseInt(ct, 10, 64)
		}
	}
	return ok, ctimes, nil
}

// swapDels is guarded, for removals, through swap_files.
func (g volGuestFS) swapDels(ctx context.Context, ops []volGuardOp) ([]volGuardResult, error) {
	files := make([]volSwapReq, len(ops))
	for k, o := range ops {
		p := g.abs(o.path)
		tmp := fmt.Sprintf(".pt-repl.sync%x%04x.tmp", time.Now().UnixNano(), k&0xffff)
		files[k] = volSwapReq{Path: p, Tmp: path.Join(path.Dir(p), tmp), Del: true, Expect: volSwapExpect(o.expect)}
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
		out[k].done = a == "DEL"
	}
	return out, nil
}
