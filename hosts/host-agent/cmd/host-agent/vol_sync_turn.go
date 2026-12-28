package main

import (
	"context"
	"fmt"
	"strings"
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
	ops, long := make([]volGuardOp, len(paths)), make([]bool, len(paths))
	for i, p := range paths {
		ops[i] = volGuardOp{del: true, path: p, expect: locals[p].guard()}
		at := volSwapStateOf(g.mountID, g.abs(p)).busySince
		long[i] = !at.IsZero() && time.Since(at) >= volSwapBusyFor
	}
	res, err := g.guarded(ctx, ops)
	if err != nil {
		return 0, 0, err
	}
	for i, r := range res {
		// The agent never removes a file that is open. Asked to all the same,
		// it says busy only of a database, which stays with its program.
		if long[i] && !r.done && !r.again {
			if r.done, err = g.setAside(ctx, paths[i], locals[paths[i]].ino); err != nil {
				return 0, 0, err
			}
		}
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

// volAsideScript gives the file at "$2" the first of the names after it that is
// free, if it is still inode "$1", and says so once it is no longer there. One
// rename: whenever it is cut off, the file has one name or the other, and
// whoever has it open goes on writing to it.
const volAsideScript = `
ino=$1 p=$2; shift 2
at() { [ "$(stat -c %i -- "$p" 2>/dev/null)" = "$ino" ]; }
at || exit 0
for to; do
  if [ -e "$to" ] || [ -L "$to" ]; then continue; fi
  mv -n -- "$p" "$to"
  break
done
at || echo ASIDE`

// setAside makes the file at p, inode ino, a conflict copy.
func (g volGuestFS) setAside(ctx context.Context, p string, ino uint64) (bool, error) {
	label := volSwapLabel()
	cmd := []string{"sh", "-c", volAsideScript, "sh", fmt.Sprint(ino), g.abs(p), g.abs(volimg.ConflictCopyName(p, label, 0))}
	for n := 2; n < 20; n++ {
		cmd = append(cmd, g.abs(volimg.ConflictCopyName(p, fmt.Sprintf("%s %d", label, n), 0)))
	}
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 5_000}, nil, 8*time.Second)
	return strings.TrimSpace(r.Stdout) == "ASIDE", err
}
