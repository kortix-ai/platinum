package main

import (
	"context"
	"fmt"
	"log"
	"slices"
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
// same, and the program keeps it as a conflict copy, unless it is a SQLite
// database (volAsideScript). Until then it is not touched: moved and put back,
// it would have another ctime, and read as the guest's own change.
func (g volGuestFS) makeWay(ctx context.Context, paths []string, locals map[string]volLocal, inWay volSyncInWay) (kept, again int, err error) {
	if len(paths) == 0 {
		return 0, 0, nil
	}
	ops, busy := make([]volGuardOp, len(paths)), make([]volSwapState, len(paths))
	for i, p := range paths {
		ops[i] = volGuardOp{del: true, path: p, expect: locals[p].guard()}
		busy[i] = volSwapStateOf(g.mountID, g.abs(p))
	}
	g.leaveOpen = true
	res, err := g.guarded(ctx, ops)
	if err != nil {
		return 0, 0, err
	}
	for i, r := range res {
		// If one that was open for long cannot be set aside, it is still in the
		// way, and no change of the guest's that the merge would settle: so
		// another sync comes, and need not wait as long again.
		if at := busy[i].busySince; !r.done && !at.IsZero() && time.Since(at) >= volSwapBusyFor {
			if r.done, err = g.setAside(ctx, paths[i], locals[paths[i]].ino); err != nil {
				return 0, 0, err
			}
			if r.again = !r.done; r.done {
				busy[i] = volSwapState{}
			}
			volSwapNote(g.mountID, g.abs(paths[i]), busy[i])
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
// free, if it is still inode "$1". One rename: whenever it is cut off, the file
// has one name or the other, and whoever has it open goes on writing to it.
//
// "ASIDE <inode> <name>": it has that name now. "BUSY": it is a SQLite
// database, or belongs to one, by its first bytes or the files beside it.
// Without its -wal the last commits are gone, and its program can write no
// more. "STAYS": anything else.
//
// A program can put another file there right before the rename, with the same
// inode number even (hence %w, when it was made, which busybox does not say),
// and that one is moved then, a database perhaps. It goes back, by a link, which
// never replaces what the program has put there since. If there is something,
// the other file stays where it is, and the answer names it.
//
// A folder that comes to be at the name would take the file in: mv -T does not,
// and where mv has none, the file is taken out again.
const volAsideScript = `
ino=$1 p=$2; shift 2
id() { stat -c '%i %w' -- "$1" 2>/dev/null; }
was=$(id "$p")
is() { [ -f "$1" ] && [ ! -L "$1" ] && [ "$(id "$1")" = "$was" ]; }
there() { [ -e "$1" ] || [ -L "$1" ]; }
sqlite() {
  for s in -wal -journal -shm; do
    if [ -e "$p$s" ]; then return 0; fi
    case $p in *"$s") if [ -e "${p%"$s"}" ]; then return 0; fi ;; esac
  done
  h=$(head -c 15 -- "$p" 2>/dev/null) || return 0
  [ "$h" = "SQLite format 3" ]
}
T=; if mv --help 2>&1 | grep -q -e -T; then T=-T; fi
for to; do
  if there "$to"; then continue; fi
  if [ "${was%% *}" != "$ino" ] || ! is "$p"; then break; fi
  if sqlite; then echo BUSY; exit 0; fi
  mv -n $T -- "$p" "$to"
  if is "$to"; then echo "ASIDE $ino $to"; exit 0; fi
  at=$to; if [ -z "$T" ] && there "$to/${p##*/}"; then at=$to/${p##*/}; fi
  if there "$at" && ! there "$p"; then
    if [ -d "$at" ]; then mv -n $T -- "$at" "$p"; else ln -- "$at" "$p" && rm -f -- "$at"; fi
  fi
  if there "$to"; then echo "STAYS, and there is another $to"; exit 0; fi
  break
done
echo STAYS`

// volAsideNames is how many names are tried in one go.
const volAsideNames = 19

// setAside makes the file at p, inode ino, a conflict copy.
func (g volGuestFS) setAside(ctx context.Context, p string, ino uint64) (bool, error) {
	label := volSwapLabel()
	names := []string{g.abs(volimg.ConflictCopyName(p, label, 0))}
	for n := 2; n <= volAsideNames; n++ {
		names = append(names, g.abs(volimg.ConflictCopyName(p, fmt.Sprintf("%s %d", label, n), 0)))
	}
	cmd := append([]string{"sh", "-c", volAsideScript, "sh", fmt.Sprint(ino), g.abs(p)}, names...)
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 5_000}, nil, 8*time.Second)
	if err != nil {
		return false, err
	}
	aside := r.ExitCode == 0 && slices.ContainsFunc(names, func(name string) bool { return r.Stdout == fmt.Sprintf("ASIDE %d %s\n", ino, name) })
	if !aside && r.Stdout != "BUSY\n" {
		log.Printf("[host-agent] %s: sync %s: %s, inode %d, cannot be set aside: exit %d, %.600q %s", g.sandboxID, g.mountID, p, ino, r.ExitCode, r.Stdout, strings.TrimSpace(r.Stderr))
	}
	return aside, nil
}
