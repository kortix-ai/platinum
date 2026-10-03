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
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volLogNamespaceOp: entries applied one by one in order, not folded per path.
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
				if m := d.Mode & 0o7777; m != 0 {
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
// inode the file keeps), a removed folder as gone. Last record per path wins,
// as vold keeps them.
func volNSRecords(steps []volNSStep) []vold.AdoptEntry {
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
			put(vold.AdoptEntry{Path: s.e.SrcPath, Vid: s.e.SrcBaseVid, Gone: true})
			if size, mtimeMs, ino, ok := volParseStatLine(s.expSrc); ok {
				put(vold.AdoptEntry{Path: s.e.Path, Vid: s.e.Vid, Size: size, MtimeMs: mtimeMs, Ino: ino})
			}
		case 'R':
			put(vold.AdoptEntry{Path: s.e.Path, Vid: s.e.BaseVid, Gone: true})
		}
	}
	out := make([]vold.AdoptEntry, 0, len(order))
	for _, p := range order {
		out = append(out, byPath[p])
	}
	return out
}

// volLogCurOf is the version the guest holds at a file path, when it is one
// this mount knows: what a sync or the log last wrote there (still exactly
// as written), nothing where the log removed it, or the mount's commit's
// version while the guest still has it untouched.
func volLogCurOf(ctx context.Context, mountID string, mIdx *volimg.Index, done map[string]volSyncedFile, p string, local volLocal) (string, bool, error) {
	mE, inM, err := mIdx.Lookup(ctx, p)
	if err != nil {
		return "", false, err
	}
	if !inM {
		mE = nil
	}
	if d, ok := done[p]; ok && local.raw != "" && local.raw == d.raw {
		return volimg.VidString(d.vid), true, nil
	}
	if r, ok := volLogRecFor(mountID, p); ok && r.op == "del" && !local.exists {
		return "", true, nil
	}
	if mE != nil && mE.Type == volimg.TypeFile && local.raw != "" && local.matches(mE) {
		return volimg.VidString(mE.Vid), true, nil
	}
	if mE == nil && !local.exists {
		return "", true, nil
	}
	return "", false, nil
}

// volLogApplyNS applies a run of mv, mkdir and rmdir entries.
func volLogApplyNS(ctx context.Context, sandboxID, mountID string, entries []volLogEntry) (n map[string]int, err error) {
	n = map[string]int{}
	t0 := time.Now()
	defer func() {
		e := ""
		if err != nil {
			e = " err=" + err.Error()
		}
		log.Printf("[perf] %s volume.logapply %s ns entries=%d applied=%d kept=%d skipped=%d took=%s%s",
			sandboxID, mountID, len(entries), n["applied"], n["kept"], n["skipped"], time.Since(t0).Round(time.Millisecond), e)
	}()
	c := volClient()
	gw := volGW.Load()
	if c == nil || gw == nil {
		return n, errVolUnavailable
	}
	mi, err := c.Mount(ctx, mountID, 0)
	if errors.Is(err, vold.ErrNotFound) {
		return n, errVolMountGone
	}
	if err != nil {
		return n, err
	}
	if mi.SandboxID != sandboxID || mi.Closed || mi.ReadOnly || mi.View || mi.SubPath != "" {
		n["skipped"] = len(entries)
		return n, nil
	}
	gen := mi.Generation
	defer volFileGate(mountID)()
	if mi, err = c.Mount(ctx, mountID, 0); err != nil {
		return n, err
	}
	if mi.SandboxID != sandboxID || mi.Closed || mi.Generation != gen {
		return n, fmt.Errorf("%w: mount %s is not live on %s", errVolMountGone, mountID, sandboxID)
	}
	st := gw.BlockStore()
	mIdx, err := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(mi.BaseRef))
	if err != nil {
		return n, fmt.Errorf("logapply: mount index: %w", err)
	}

	// The writer's own entries: a move's destination is the plain file the
	// entry names (not a database by its header), a mkdir's folder gives
	// its mode and owner. One that does not check out is the merge's.
	idxs := map[string]*volimg.Index{}
	imgs := map[string]*volimg.ImageMap{}
	writerEntry := func(e volLogEntry) (*volimg.Entry, error) {
		idx := idxs[e.Commit.CommitID]
		if idx == nil {
			x, lerr := volimg.LoadIndex(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(e.Commit))
			if lerr != nil {
				return nil, lerr
			}
			idx = x
			idxs[e.Commit.CommitID] = idx
		}
		we, ok, err := idx.Lookup(ctx, e.Path)
		if err != nil || !ok {
			return nil, err
		}
		return we, nil
	}
	dirs := map[string]*volimg.Entry{}
	var run []volLogEntry
	var paths []string
	for _, e := range entries {
		if !volimg.ValidIndexPath(e.Path) || volimg.IsTransient(e.Path) || volLogNeverFast(e.Path) ||
			e.Op == "mv" && (!volimg.ValidIndexPath(e.SrcPath) || volimg.IsTransient(e.SrcPath) || volLogNeverFast(e.SrcPath) || e.SrcPath == e.Path) {
			n["skipped"]++
			continue
		}
		if e.Op == "mv" || e.Op == "mkdir" {
			we, werr := writerEntry(e)
			if werr != nil {
				log.Printf("[host-agent] %s: logapply %s: commit %s: %v (left to the merge)", sandboxID, mountID, e.Commit.CommitID, werr)
			}
			ok := we != nil && volimg.VidString(we.Vid) == e.Vid
			if ok && e.Op == "mkdir" {
				ok = we.Type == volimg.TypeDir
				dirs[e.Path] = we
			}
			if ok && e.Op == "mv" {
				ok = we.Type == volimg.TypeFile && we.Nlink <= 1
				if ok {
					img, seen := imgs[e.Commit.CommitID]
					if !seen {
						if x, lerr := volimg.LoadImage(ctx, st, mi.OrgID, mi.VolumeID, volimgRef(e.Commit)); lerr == nil {
							img = x
						}
						imgs[e.Commit.CommitID] = img
					}
					ok = img != nil && !volLogIsSQLite(ctx, gw, mi.OrgID, img, we)
				}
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
		return n, nil
	}
	g := volGuestFS{sandboxID: sandboxID, root: mi.MountPath}
	locals, err := g.statAll(ctx, paths)
	if err != nil {
		return n, err
	}
	synced, _ := volSynced.LoadOrStore(mountID, map[string]volSyncedFile{})
	done := synced.(map[string]volSyncedFile)
	var curErr error
	steps, pn := volLogPlanNS(run, locals, func(p string, l volLocal) (string, bool) {
		v, ok, err := volLogCurOf(ctx, mountID, mIdx, done, p, l)
		if err != nil && curErr == nil {
			curErr = err
		}
		return v, ok
	})
	if curErr != nil {
		return n, fmt.Errorf("logapply: mount index: %w", curErr)
	}
	for k, v := range pn {
		n[k] += v
	}
	if len(steps) == 0 {
		return n, nil
	}

	// A chunk of steps at a time, in order: commits are held from a chunk's
	// records to its made folders' records.
	notes := map[string]volLogRec{}
	defer func() { volLogNote(mountID, notes) }()
	for i := 0; i < len(steps); i += volNSChunk {
		cn, err := g.runNS(ctx, c, mountID, gen, steps[i:min(i+volNSChunk, len(steps))], dirs, done, notes)
		n["applied"], n["kept"] = n["applied"]+cn["applied"], n["kept"]+cn["kept"]
		if err != nil {
			return n, err
		}
	}
	return n, nil
}

// volNSChunk bounds one guest exec's steps (its argument list).
const volNSChunk = 200

// runNS records, runs and notes one chunk of planned steps.
func (g volGuestFS) runNS(ctx context.Context, c *vold.Client, mountID string, gen int, steps []volNSStep,
	dirs map[string]*volimg.Entry, done map[string]volSyncedFile, notes map[string]volLogRec) (map[string]int, error) {
	n := map[string]int{}
	holder := fmt.Sprintf("log:%d", volLogHolds.Add(1))
	hctx, hcancel := context.WithTimeout(context.Background(), 20*time.Second)
	err := c.HoldAs(hctx, mountID, gen, holder, volLogHoldLease)
	hcancel()
	release := func() {
		rctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = c.HoldAs(rctx, mountID, gen, holder, 0)
	}
	if err != nil {
		release()
		return n, fmt.Errorf("logapply: hold commits: %w", err)
	}
	defer release()
	if recs := volNSRecords(steps); len(recs) > 0 {
		if err := c.Adopt(ctx, mountID, gen, recs); err != nil {
			return n, fmt.Errorf("logapply: record moves: %w", err)
		}
	}
	res, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: volNSArgs(g.abs, steps, dirs), TimeoutMs: 10_000}, nil, 12*time.Second)
	if err != nil {
		return n, err
	}
	lines := strings.Split(strings.TrimRight(res.Stdout, "\n"), "\n")
	if res.ExitCode != 0 || len(lines) != len(steps) {
		return n, fmt.Errorf("guest log batch: exit %d, %d of %d answers: %s", res.ExitCode, len(lines), len(steps), strings.TrimSpace(res.Stderr))
	}
	var made []vold.AdoptEntry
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
		case 'K':
			if _, _, ino, ok := volParseStatLine(rest); ok {
				made = append(made, vold.AdoptEntry{Path: s.e.Path, Vid: s.e.Vid, Dir: true, Ino: ino})
			}
			notes[s.e.Path] = volLogRec{op: "put", vid: vid(s.e.Vid), at: now}
		case 'R':
			notes[s.e.Path] = volLogRec{op: "del", vid: vid(s.e.BaseVid), at: now}
		}
	}
	if len(made) > 0 {
		// Still under the hold: the next commit sees the folders as the
		// writer's, never as this mount's own mkdir.
		if err := c.Adopt(ctx, mountID, gen, made); err != nil {
			log.Printf("[host-agent] %s: logapply %s: record %d folders: %v", g.sandboxID, mountID, len(made), err)
		}
	}
	return n, nil
}
