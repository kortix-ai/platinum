package main

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// A path that head has as something else by now: a file or a link that became
// a folder, a file that became a link. What the guest has there goes first,
// and only then can head's be made.

// volSyncInWay are the paths at which the guest keeps what it has, so what
// head has there, and below there, cannot be made.
type volSyncInWay map[string]bool

func (w volSyncInWay) has(p string) bool {
	for ; p != "" && !w[p]; p = volimg.ParentOf(p) {
	}
	return p != ""
}

// makeWay takes the files and links at paths away, and nothing with them that
// a program in the guest wrote: one stays (inWay) when it is not the one the
// sync saw (locals), or while a program has it open for writing. again counts
// those of the second kind. After volSwapBusyFor such a file goes all the
// same, and the program keeps it as a conflict copy.
func (g volGuestFS) makeWay(ctx context.Context, paths []string, locals map[string]volLocal, inWay volSyncInWay) (kept, again int, err error) {
	if len(paths) == 0 {
		return 0, 0, nil
	}
	ops := make([]volGuardOp, len(paths))
	for i, p := range paths {
		ops[i] = volGuardOp{del: true, path: p, expect: locals[p].guard()}
		at := volSwapStateOf(g.mountID, g.abs(p)).busySince
		if !g.swap || at.IsZero() || time.Since(at) < volSwapBusyFor {
			continue
		}
		if ops[i].expect, err = g.swapEmpty(ctx, p, ops[i].expect); err != nil {
			return 0, 0, err
		}
	}
	res, err := g.guarded(ctx, ops)
	if err != nil {
		return 0, 0, err
	}
	for i, r := range res {
		switch {
		case r.done:
			continue
		case r.again:
			again++
		default:
			kept++
		}
		inWay[paths[i]] = true
	}
	return kept, again, nil
}

// swapEmpty puts an empty file in the place of p's, which a removal never
// takes from a program that has it open, and returns what to expect there now.
func (g volGuestFS) swapEmpty(ctx context.Context, p, expect string) (string, error) {
	tmp := volimg.Join(volimg.ParentOf(p), fmt.Sprintf(".pt-repl.sync%x.tmp", time.Now().UnixNano()))
	if err := g.stageAt(ctx, tmp, &volimg.Entry{Mode: 0o600}, func(io.Writer) error { return nil }); err != nil {
		return "", err
	}
	ls, err := g.statAll(ctx, []string{tmp})
	if err != nil {
		return "", err
	}
	res, err := g.swapFiles(ctx, []volSwapReq{{Path: g.abs(p), Tmp: g.abs(tmp), Staged: volSwapExpect(ls[tmp].raw), Expect: volSwapExpect(expect)}})
	if err != nil || !res[0].done {
		return expect, err
	}
	return ls[tmp].raw, nil
}
