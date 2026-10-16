package main

// The drive change log's moves and folder ops, receiver side.
//
// A writer logs a file it moved unchanged as one mv entry (both paths, both
// base versions), a new empty folder as mkdir and a folder it removed empty
// as rmdir (vol_drivelog.go, volLogChanges). A receiver applies them in seq
// order, each only where the guest holds exactly what the writer's base had:
//
//   - mv: the source is the guest's file at the entry's source version, the
//     destination is absent (or the guest's file at the version the writer
//     replaced) and its folder is there. The guest renames the file: no data
//     moves, and the inode, size and mtime stay.
//   - mkdir: the path is absent and its folder is there.
//   - rmdir: the path is a folder, and empty (rmdir refuses one that is not:
//     a file the guest made inside it keeps it).
//
// Anything else is left to the merge, and the next volume.sync brings the
// result. Every op is guarded again in the guest a few microseconds before
// it acts, against the exact stat the plan decided on, so a change the guest
// made meanwhile stays. A run's ops are planned against the state the
// earlier ones leave, so a chain a->b->c applies in one guest call; one the
// guest refused leaves the ops after it that depend on it refused too.
//
// Nothing echoes: a move is recorded before it runs (the source as gone,
// the destination as the writer's version, matched by the inode the file
// keeps), a removed folder as gone, and a made folder as the writer's by its
// inode, all under the commit hold. The hold-back records (volLogNote) cover
// both of a move's paths.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volLogNamespaceOp: entries applied one by one in order, not folded per
// path; in a fold they are barriers the file changes at their paths (and
// folders, and under them) never cross (volLogFold, volLogUnits).
func volLogNamespaceOp(op string) bool {
	return op == "mv" || op == "mkdir" || op == "rmdir"
}

// volNSStep is one planned guest op: M (move), K (mkdir) or R (rmdir).
type volNSStep struct {
	e      volLogEntry
	kind   byte
	expSrc string // M: the source's stat line
	expDst string // M: the destination's stat line, MISSING: absent
}

// volLogPlanNS decides which of a run of mv/mkdir/rmdir entries (seq order)
// the guest gets. locals is the guest's state of every path and parent the
// entries name; cur gives the version the guest holds at a file path when
// it is one this mount knows (known false otherwise). Pure: the guest ops
// are guarded again when they run.
func volLogPlanNS(entries []volLogEntry, locals map[string]volLocal, cur func(p string, l volLocal) (vid string, known bool)) ([]volNSStep, map[string]int) {
	n := map[string]int{}
	sim := make(map[string]volLocal, len(locals))
	for p, l := range locals {
		sim[p] = l
	}
	simCur := map[string]string{} // versions the planned ops leave
	curOf := func(p string) (string, bool) {
		if v, ok := simCur[p]; ok {
			return v, true
		}
		return cur(p, sim[p])
	}
	dirOK := func(p string) bool {
		d := volimg.ParentOf(p)
		if d == "" {
			return true
		}
		l := sim[d]
		return l.exists && l.isDir && !l.isLink
	}
	absent := func(l volLocal) bool { return !l.exists && !l.isLink }
	plainFile := func(l volLocal) bool { return l.exists && !l.isDir && !l.isLink && l.raw != "" }
	var steps []volNSStep
	for _, e := range entries {
		switch e.Op {
		case "mv":
			src, dst := e.SrcPath, e.Path
			ls, ld := sim[src], sim[dst]
			sv, sk := curOf(src)
			dv, dk := curOf(dst)
			if sk && sv == "" && absent(ls) && dk && dv == e.Vid {
				continue // already there
			}
			dstOK := absent(ld)
			if e.BaseVid != "" {
				dstOK = dk && dv == e.BaseVid && plainFile(ld)
			}
			if !sk || sv != e.SrcBaseVid || !plainFile(ls) || !dstOK || !dirOK(dst) {
				n["kept"]++
				continue
			}
			st := volNSStep{e: e, kind: 'M', expSrc: ls.raw, expDst: "MISSING"}
			if e.BaseVid != "" {
				st.expDst = ld.raw
			}
			steps = append(steps, st)
			sim[dst], sim[src] = ls, volLocal{}
			simCur[dst], simCur[src] = e.Vid, ""
		case "mkdir":
			l := sim[e.Path]
			if l.exists && l.isDir && !l.isLink {
				continue // already there
			}
			if !absent(l) || !dirOK(e.Path) {
				n["kept"]++
				continue
			}
			steps = append(steps, volNSStep{e: e, kind: 'K'})
			sim[e.Path] = volLocal{exists: true, isDir: true}
		case "rmdir":
			l := sim[e.Path]
			if absent(l) {
				continue // already gone
			}
			if !l.isDir || l.isLink {
				n["kept"]++
				continue
			}
			steps = append(steps, volNSStep{e: e, kind: 'R'})
			sim[e.Path] = volLocal{}
			simCur[e.Path] = ""
		default:
			n["skipped"]++
		}
	}
	return steps, n
}

// volNSScript runs planned steps in order, each guarded in place:
//
//	M src dst expSrc expDst  rename src to dst if src is still expSrc and
//	                         dst still expDst (MISSING: absent), in a folder
//	K path mode owner        make the folder if path is absent, in a folder;
//	                         owner "-" keeps the agent's
//	R path                   remove the folder if it is one and empty
//
// One line per step: OK (K: "OK <stat of the folder>") or KEPT.
const volNSScript = `
st() { stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING; }
dirok() { [ -d "$1" ] && [ ! -L "$1" ]; }
absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
while [ $# -gt 0 ]; do
  op=$1; shift
  case $op in
  M) s=$1; d=$2; es=$3; ed=$4; shift 4
     if [ "$ed" = MISSING ]; then absent "$d"; else [ "$(st "$d")" = "$ed" ]; fi
     if [ $? = 0 ] && [ "$(st "$s")" = "$es" ] && dirok "${d%/*}" && mv -f -- "$s" "$d"; then echo OK; else echo KEPT; fi ;;
  K) p=$1; m=$2; o=$3; shift 3
     if absent "$p" && dirok "${p%/*}" && mkdir -m "$m" -- "$p" 2>/dev/null; then
       if [ "$o" != - ]; then chown -h -- "$o" "$p" 2>/dev/null; chmod -- "$m" "$p" 2>/dev/null; fi
       echo "OK $(st "$p")"
     else echo KEPT; fi ;;
  R) p=$1; shift
     if dirok "$p" && rmdir -- "$p" 2>/dev/null; then echo OK; else echo KEPT; fi ;;
  *) exit 2 ;;
  esac
done`

// volNSArgs is the script's argument list for steps; dirs gives a mkdir's
// mode and owner.
func volNSArgs(abs func(string) string, steps []volNSStep, dirs map[string]*volimg.Entry) []string {
	args := []string{"sh", "-c", volNSScript, "sh"}
	for _, s := range steps {
		switch s.kind {
		case 'M':
			args = append(args, "M", abs(s.e.SrcPath), abs(s.e.Path), s.expSrc, s.expDst)
		case 'K':
			mode, owner := uint32(0o755), "-"
			if d := dirs[s.e.Path]; d != nil {
				if m := volGuestMode(d.Mode); m != 0 {
					mode = m
				}
				if d.UID != 0 || d.GID != 0 {
					owner = fmt.Sprintf("%d:%d", d.UID, d.GID)
				}
			}
			args = append(args, "K", abs(s.e.Path), fmt.Sprintf("%o", mode), owner)
		case 'R':
			args = append(args, "R", abs(s.e.Path))
		}
	}
	return args
}

// volNSRecords are the adoption records a run's steps need before they run:
// a move's source as gone and its destination as the writer's version (the
// inode the file keeps), a removed folder as gone, and a folder to be made
// as the writer's (Pending: matched by type until runNS records its inode,
// as the sync records the folders it makes). Unrecorded, a folder made by a
// host agent killed before its record read as this mount's own mkdir at the
// next commit: the log sent it back and the merge brought back the folders
// the writer had since removed (an rm -rf, a folder moved away). Last record
// per path wins, as vold keeps them. at (unix ms) marks them log-applied
// (AdoptEntry.LogAt), so the hold-back outlives a host agent restart.
func volNSRecords(steps []volNSStep, at int64) []vold.AdoptEntry {
	byPath := map[string]vold.AdoptEntry{}
	var order []string
	put := func(a vold.AdoptEntry) {
		if _, ok := byPath[a.Path]; !ok {
			order = append(order, a.Path)
		}
		byPath[a.Path] = a
	}
	for _, s := range steps {
		switch s.kind {
		case 'M':
			put(vold.AdoptEntry{Path: s.e.SrcPath, Vid: s.e.SrcBaseVid, Gone: true, LogAt: at})
			if size, mtimeMs, ino, ok := volParseStatLine(s.expSrc); ok {
				put(vold.AdoptEntry{Path: s.e.Path, Vid: s.e.Vid, Size: size, MtimeMs: mtimeMs, Ino: ino, LogAt: at})
			}
		case 'K':
			put(vold.AdoptEntry{Path: s.e.Path, Vid: s.e.Vid, Dir: true, Pending: true, LogAt: at})
		case 'R':
			put(vold.AdoptEntry{Path: s.e.Path, Vid: s.e.BaseVid, Gone: true, LogAt: at})
		}
	}
	out := make([]vold.AdoptEntry, 0, len(order))
	for _, p := range order {
		out = append(out, byPath[p])
	}
	return out
}

// stepNS applies a run of mv, mkdir and rmdir entries, in seq order, under
// the mount's file gate (a step of volLogApply, between the file batches
// before and after it).
func (a *volLogApplier) stepNS(ctx context.Context, s volLogStep) error {
	n := a.n
	// The writer's own entries: a move's destination is the plain file the
	// entry names (not a database by its header), a mkdir's folder gives
	// its mode and owner. One that does not check out is the merge's.
	var check []*volLogEff
	for _, e := range s.ns {
		if e.Op == "mv" || e.Op == "mkdir" && e.inlineEntry() == nil {
			check = append(check, e)
		}
	}
	a.sources(ctx, check)
	dirs := map[string]*volimg.Entry{}
	var run []volLogEntry
	var paths []string
	for _, eff := range s.ns {
		e := eff.volLogEntry
		if !volimg.ValidIndexPath(e.Path) || volimg.IsTransient(e.Path) || volLogNeverFast(e.Path) ||
			e.Op == "mv" && (!volimg.ValidIndexPath(e.SrcPath) || volimg.IsTransient(e.SrcPath) || volLogNeverFast(e.SrcPath) || e.SrcPath == e.Path) {
			n["skipped"]++
			continue
		}
		if ie := e.inlineEntry(); ie != nil && e.Op == "mkdir" {
			dirs[e.Path] = ie // its mode and owner came with it
		} else if e.Op == "mv" || e.Op == "mkdir" {
			src := a.srcs[e.Commit.CommitID]
			var we *volimg.Entry
			if src.err != nil {
				log.Printf("[host-agent] %s: logapply %s: commit %s: %v (left to the merge)", a.sandboxID, a.mountID, e.Commit.CommitID, src.err)
			} else if x, ok, err := src.idx.Lookup(ctx, e.Path); err == nil && ok {
				we = x
			}
			ok := we != nil && volimg.VidString(we.Vid) == e.Vid
			if ok && e.Op == "mkdir" {
				ok = we.Type == volimg.TypeDir
				dirs[e.Path] = we
			}
			if ok && e.Op == "mv" {
				ok = we.Type == volimg.TypeFile && we.Nlink <= 1 && !volLogIsSQLite(ctx, a.gw, a.org, src.img, we)
			}
			if !ok {
				n["skipped"]++
				continue
			}
		}
		run = append(run, e)
		for _, p := range []string{e.Path, e.SrcPath} {
			if p != "" {
				paths = append(paths, p)
				if d := volimg.ParentOf(p); d != "" {
					paths = append(paths, d)
				}
			}
		}
	}
	if len(run) == 0 {
		return nil
	}
	slices.Sort(paths) // a run of nested mkdirs names each folder many times
	paths = slices.Compact(paths)
	defer a.lockFiles(paths)()
	mi, err := a.c.Mount(ctx, a.mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return errVolMountGone
	}
	if err != nil {
		return err
	}
	if mi.SandboxID != a.sandboxID || mi.Closed || mi.Generation != a.gen {
		return fmt.Errorf("%w: mount %s is not live on %s", errVolMountGone, a.mountID, a.sandboxID)
	}
	mIdx, err := volimg.LoadIndex(ctx, a.gw.BlockStore(), a.org, a.volumeID, volimgRef(mi.BaseRef))
	if err != nil {
		return fmt.Errorf("logapply: mount index: %w", err)
	}
	locals, err := a.g.statAll(ctx, paths)
	if err != nil {
		return err
	}
	synced, _ := volSynced.LoadOrStore(a.mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)
	steps, pn := volLogPlanNS(run, locals, func(p string, l volLocal) (string, bool) {
		return volLogCurOf(ctx, a.mountID, mIdx, done, p, l)
	})
	for k, v := range pn {
		n[k] += v
	}
	if len(steps) == 0 {
		return nil
	}

	// A chunk of steps at a time, in order: commits are held from a chunk's
	// records to its made folders' records.
	notes := map[string]volLogRec{}
	defer func() { volLogNote(a.mountID, notes) }()
	for i := 0; i < len(steps); i += volNSChunk {
		if err := a.runNS(ctx, steps[i:min(i+volNSChunk, len(steps))], dirs, done, notes); err != nil {
			return err
		}
	}
	return nil
}

// volNSChunk bounds one guest exec's steps (its argument list).
const volNSChunk = 200

// runNS records, runs and notes one chunk of planned steps.
func (a *volLogApplier) runNS(ctx context.Context, steps []volNSStep,
	dirs map[string]*volimg.Entry, done map[string]volSyncedFile, notes map[string]volLogRec) error {
	n, c, g, mountID, gen := a.n, a.c, a.g, a.mountID, a.gen
	release, err := a.hold(ctx)
	if err != nil {
		return err
	}
	defer release()
	recs := volNSRecords(steps, time.Now().UnixMilli())
	if len(recs) > 0 {
		if err := c.Adopt(ctx, mountID, gen, recs); err != nil {
			return fmt.Errorf("logapply: record moves: %w", err)
		}
	}
	res, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: volNSArgs(g.abs, steps, dirs), TimeoutMs: 10_000}, nil, 12*time.Second)
	if err != nil {
		return err
	}
	lines := strings.Split(strings.TrimRight(res.Stdout, "\n"), "\n")
	if res.ExitCode != 0 || len(lines) != len(steps) {
		return fmt.Errorf("guest log batch: exit %d, %d of %d answers: %s", res.ExitCode, len(lines), len(steps), strings.TrimSpace(res.Stderr))
	}
	var made, placed []vold.AdoptEntry
	byPath := map[string]vold.AdoptEntry{}
	for _, r := range recs {
		byPath[r.Path] = r
	}
	now := time.Now()
	vid := func(s string) [16]byte { v, _ := volimg.ParseULID(s); return v }
	for i, l := range lines {
		s := steps[i]
		tag, rest, _ := strings.Cut(l, " ")
		if tag != "OK" {
			n["kept"]++
			continue
		}
		n["applied"]++
		switch s.kind {
		case 'M':
			done[s.e.Path] = volSyncedFile{vid: vid(s.e.Vid), raw: s.expSrc}
			delete(done, s.e.SrcPath)
			notes[s.e.SrcPath] = volLogRec{op: "del", vid: vid(s.e.SrcBaseVid), at: now}
			notes[s.e.Path] = volLogRec{op: "put", vid: vid(s.e.Vid), at: now}
			if r, ok := byPath[s.e.Path]; ok && !r.Gone {
				placed = append(placed, r)
			}
		case 'K':
			if _, _, ino, ok := volParseStatLine(rest); ok {
				made = append(made, vold.AdoptEntry{Path: s.e.Path, Vid: s.e.Vid, Dir: true, Ino: ino, LogAt: now.UnixMilli()})
			}
			notes[s.e.Path] = volLogRec{op: "put", vid: vid(s.e.Vid), at: now}
		case 'R':
			notes[s.e.Path] = volLogRec{op: "del", vid: vid(s.e.BaseVid), at: now}
		}
	}
	if len(made) > 0 {
		// Still under the hold: the records by inode replace the ones made
		// ahead (volNSRecords).
		if err := c.Adopt(ctx, mountID, gen, made); err != nil {
			log.Printf("[host-agent] %s: logapply %s: record %d folders: %v", g.sandboxID, mountID, len(made), err)
		}
	}
	volPlaced(ctx, c, mountID, gen, placed)
	return nil
}
