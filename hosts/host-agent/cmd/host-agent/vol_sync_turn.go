package main

import (
	"context"
	"fmt"
	"log"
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
// database (volAsideScript).
func (g volGuestFS) makeWay(ctx context.Context, paths []string, locals map[string]volLocal, inWay volSyncInWay) (kept, again int, err error) {
	if len(paths) == 0 {
		return 0, 0, nil
	}
	ops, busy := make([]volGuardOp, len(paths)), make([]volSwapState, len(paths))
	for i, p := range paths {
		ops[i] = volGuardOp{del: true, path: p, expect: locals[p].guard()}
		busy[i] = volSwapStateOf(g.mountID, g.abs(p))
	}
	res, err := g.guarded(ctx, ops)
	if err != nil {
		return 0, 0, err
	}
	for i, r := range res {
		// The agent never removes a file that is open. One it was busy with for
		// long, and keeps now, is set aside. If that cannot be, it is still in
		// the way, and no change of the guest's that the merge would settle: so
		// another sync comes, and need not wait as long again.
		if at := busy[i].busySince; !r.done && !r.again && !at.IsZero() && time.Since(at) >= volSwapBusyFor {
			if r.done, err = g.setAside(ctx, paths[i], locals[paths[i]].ino); err != nil {
				return 0, 0, err
			}
			if r.again = !r.done; r.again {
				volSwapNote(g.mountID, g.abs(paths[i]), busy[i])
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
// free, if it is still inode "$1". One rename: whenever it is cut off, the file
// has one name or the other, and whoever has it open goes on writing to it.
//
// "ASIDE <inode> <name>": it is no longer there. The inode is another one when a
// program put another file there right before the rename: that one has the name
// then, and nothing is lost. "BUSY": it is a SQLite database, or belongs to one,
// by its first bytes or the files beside it. Without its -wal the last commits
// are gone, and its program can write no more. "STAYS": anything else.
//
// A folder that comes to be at the name would take the file in: mv -T does not,
// and where mv has none, the file is taken out again.
const volAsideScript = `
ino=$1 p=$2; shift 2
is() { [ "$(stat -c %i -- "$1" 2>/dev/null)" = "$ino" ]; }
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
  if [ -e "$to" ] || [ -L "$to" ]; then continue; fi
  if ! is "$p"; then break; fi
  if sqlite; then echo BUSY; exit 0; fi
  mv -n $T -- "$p" "$to"
  if is "$to/${p##*/}"; then mv -n -- "$to/${p##*/}" "$p"; fi
  if ! is "$p" && [ -f "$to" ]; then echo "ASIDE $(stat -c %i -- "$to") $to"; exit 0; fi
  break
done
echo STAYS`

// volAsideNames is how many names are tried in one go.
const volAsideNames = 19

// setAside makes the file at p, inode ino, a conflict copy.
func (g volGuestFS) setAside(ctx context.Context, p string, ino uint64) (bool, error) {
	label := volSwapLabel()
	cmd := []string{"sh", "-c", volAsideScript, "sh", fmt.Sprint(ino), g.abs(p), g.abs(volimg.ConflictCopyName(p, label, 0))}
	for n := 2; n <= volAsideNames; n++ {
		cmd = append(cmd, g.abs(volimg.ConflictCopyName(p, fmt.Sprintf("%s %d", label, n), 0)))
	}
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 5_000}, nil, 8*time.Second)
	if err != nil {
		return false, err
	}
	said := strings.TrimSpace(r.Stdout)
	aside := strings.HasPrefix(said, "ASIDE ")
	if !aside && said != "BUSY" || aside && !strings.HasPrefix(said, fmt.Sprintf("ASIDE %d ", ino)) {
		log.Printf("[host-agent] %s: sync %s: %s, inode %d, was to be set aside: %s %s", g.sandboxID, g.mountID, p, ino, said, strings.TrimSpace(r.Stderr))
	}
	return aside, nil
}
