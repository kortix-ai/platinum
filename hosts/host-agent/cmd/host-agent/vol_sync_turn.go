package main

import (
	"context"
	"errors"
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
	res, err := []volGuardResult(nil), errVolNoSwap
	if g.swap {
		res, err = g.swapDels(ctx, ops)
	}
	if errors.Is(err, errVolNoSwap) {
		res, err = g.takeAway(ctx, ops, locals)
	}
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

// asideNames are the first n names for a conflict copy of p.
func (g volGuestFS) asideNames(p string, n int) []string {
	label := volSwapLabel()
	names := []string{g.abs(volimg.ConflictCopyName(p, label, 0))}
	for k := 2; k <= n; k++ {
		names = append(names, g.abs(volimg.ConflictCopyName(p, fmt.Sprintf("%s %d", label, k), 0)))
	}
	return names
}

// volTakeAwayScript removes files where the guest has no swap_files. An rm would
// take what a program is writing with it: whether one has the file open can only
// be seen after the look, and by then another may have opened it. So each file
// gets a conflict copy's name first ("$1" is volAsideScript), where nobody opens
// it any more. Then it goes, unless a process has it open or mapped, or it is
// not what the sync saw: that one stays a conflict copy.
//
// Of a file, its path, inode and volLocal.guard, and volTakeAwayNames names. One
// line for each: DEL, ASIDE (it is a conflict copy now), KEPT (the guest's own by
// now), or BUSY (to be tried again). A SQLite database cannot be renamed under
// its program, so it is only removed at its path, while no process has it open.
const volTakeAwayScript = `
aside=$1 inos=$2; shift 2
sg() { stat -c '%s|%i|%F|%y|%z' -- "$1" 2>/dev/null; }
each() {
  n=0
  while [ $# -gt 0 ]; do
    n=$((n+1)); "$step" "$1" "$2" "$3" "$4" "$5" "$6"; shift 6
  done
}
move() {
  a=KEPT
  if [ "$(sg "$1")" = "$3" ]; then a=$(sh -c "$aside" sh "$2" "$1" "$4" "$5" "$6"); fi
  eval "a$n=\$a"
}
step=move; each "$@"
` + volOpenFilesScript + `
maps=$(cat /proc/[0-9]*/maps 2>/dev/null | grep -F -- "$inos")
inuse() { isopen "$1" || case $maps in *" $2 "*) true ;; *) false ;; esac; }
drop() {
  eval "a=\$a$n"
  case $a in
  "ASIDE $2 "*)
    a=${a#"ASIDE $2 "}
    if ! inuse "$a" "$2" && [ "$(st "$a")" = "${3%|*}" ] && rm -f -- "$a"; then echo DEL; else echo ASIDE; fi ;;
  BUSY)
    for s in "" -wal -journal -shm; do
      if isopen "$1$s"; then echo BUSY; return; fi
    done
    if [ "$(sg "$1")" = "$3" ] && rm -f -- "$1"; then echo DEL; else echo KEPT; fi ;;
  *)
    if [ "$(sg "$1")" = "$3" ]; then echo BUSY; else echo KEPT; fi ;;
  esac
}
step=drop; each "$@"`

const volTakeAwayNames = 3

// takeAway is swapDels for a guest that has no swap_files. A link has nothing
// to write to: it goes through guarded.
func (g volGuestFS) takeAway(ctx context.Context, ops []volGuardOp, locals map[string]volLocal) ([]volGuardResult, error) {
	g.swap = false
	out := make([]volGuardResult, len(ops))
	var links []volGuardOp
	var files, linkAt []int
	for i, o := range ops {
		if locals[o.path].isLink {
			links, linkAt = append(links, o), append(linkAt, i)
		} else {
			files = append(files, i)
		}
	}
	res, err := g.guarded(ctx, links)
	if err != nil {
		return nil, err
	}
	for k, r := range res {
		out[linkAt[k]] = r
	}
	for part := range slices.Chunk(files, 50) {
		var inos []string
		var args []string
		for _, i := range part {
			p, ino := ops[i].path, fmt.Sprint(locals[ops[i].path].ino)
			inos = append(inos, " "+ino+" ")
			args = append(append(args, g.abs(p), ino, ops[i].expect), g.asideNames(p, volTakeAwayNames)...)
		}
		cmd := append([]string{"sh", "-c", volTakeAwayScript, "sh", volAsideScript, strings.Join(inos, "\n")}, args...)
		r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 30_000}, nil, 35*time.Second)
		if err != nil {
			g.held.unanswered(err)
			return nil, err
		}
		lines := strings.Split(strings.TrimRight(r.Stdout, "\n"), "\n")
		if r.ExitCode != 0 || len(lines) != len(part) {
			return nil, fmt.Errorf("guest sync: take away: exit %d, %d of %d answers: %s", r.ExitCode, len(lines), len(part), strings.TrimSpace(r.Stderr))
		}
		for k, i := range part {
			out[i] = volGuardResult{tag: lines[k], done: lines[k] == "DEL" || lines[k] == "ASIDE", again: lines[k] == "BUSY"}
			if lines[k] == "ASIDE" {
				log.Printf("[host-agent] %s: sync %s: %s was in use: it is a conflict copy now", g.sandboxID, g.mountID, ops[i].path)
			}
		}
	}
	return out, nil
}

// setAside makes the file at p, inode ino, a conflict copy.
func (g volGuestFS) setAside(ctx context.Context, p string, ino uint64) (bool, error) {
	names := g.asideNames(p, volAsideNames)
	cmd := append([]string{"sh", "-c", volAsideScript, "sh", fmt.Sprint(ino), g.abs(p)}, names...)
	r, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: cmd, TimeoutMs: 5_000}, nil, 8*time.Second)
	if err != nil {
		g.held.unanswered(err)
		return false, err
	}
	aside := r.ExitCode == 0 && slices.ContainsFunc(names, func(name string) bool { return r.Stdout == fmt.Sprintf("ASIDE %d %s\n", ino, name) })
	if !aside && r.Stdout != "BUSY\n" {
		log.Printf("[host-agent] %s: sync %s: %s, inode %d, cannot be set aside: exit %d, %.600q %s", g.sandboxID, g.mountID, p, ino, r.ExitCode, r.Stdout, strings.TrimSpace(r.Stderr))
	}
	return aside, nil
}
