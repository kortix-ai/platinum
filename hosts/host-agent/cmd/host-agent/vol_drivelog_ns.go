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
//   - rmdir: the path is the folder the writer removed (the merge's rule,
//     volimg R10): the version this mount knows it by is the writer's base
//     version or older, never one made again since (a folder known by the
//     mount's commit only while its inode and ctime are the committed
//     ones: a new folder can take a removed one's inode). And it is empty (rmdir
//     refuses one that is not: a file the guest made inside it keeps it).
//
// Anything else is left to the merge, and the next volume.sync brings the
// result. Every op is guarded again in the guest a few microseconds before
// it acts, against the exact stat the plan decided on, so a change the guest
// made meanwhile stays. A move goes through swap_files (vol_swap.go), so that
// one a program makes after the guard stays as well; mkdir and rmdir refuse by
// themselves. A run's ops are planned against the state the earlier ones
// leave, so a chain a->b->c applies in one run; one the guest refused leaves
// the ops after it that depend on it refused too.
//
// Nothing echoes: a move is recorded before it runs (the source as gone,
// the destination as the writer's version, matched by the inode the file
// keeps), a removed folder as gone, and a made folder as the writer's by its
// inode (unless a later op of the run removed it), all under the commit
// hold. A step the guest did not make has its paths' records put back. The
// hold-back records (volLogNote) cover both of a move's paths.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"strconv"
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
	// M: the same for swap_files, with the ctime where no step before this
	// one moves it.
	src, dst *volSwapStamp
	// R, of a folder the log made: its version and inode. A removal the
	// guest refuses leaves the folder recorded as the writer's again
	// (volNSKeptFolder), not as gone.
	dirVid string
	dirIno uint64
}

// volNSFolder is the version of a folder the guest holds, as this mount
// knows it (volLogFolderOf).
type volNSFolder struct {
	vid   string
	known bool
	// logMade: a sync or the drive change log made it (not yet in a
	// commit of this mount's that its index shows).
	logMade bool
}

// volLogPlanNS decides which of a run of mv/mkdir/rmdir entries (seq order)
// the guest gets. locals is the guest's state of every path and parent the
// entries name; cur gives the version the guest holds at a file path when
// it is one this mount knows (known false otherwise), folder the same for a
// folder. Pure: the guest ops are guarded again when they run.
func volLogPlanNS(entries []volLogEntry, locals map[string]volLocal, cur func(p string, l volLocal) (vid string, known bool),
	folder func(p string, l volLocal) volNSFolder) ([]volNSStep, map[string]int) {
	n := map[string]int{}
	sim := make(map[string]volLocal, len(locals))
	for p, l := range locals {
		sim[p] = l
	}
	simCur := map[string]string{}      // versions the planned ops leave
	simDir := map[string]volNSFolder{} // folders the planned ops make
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
			st := volNSStep{e: e, kind: 'M', expSrc: ls.raw, expDst: "MISSING", src: volSwapExpect(ls.guard())}
			if e.BaseVid != "" {
				st.expDst, st.dst = ld.raw, volSwapExpect(ld.guard())
			}
			steps = append(steps, st)
			ls.ctimeNs, ls.cline = 0, ""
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
			simDir[e.Path] = volNSFolder{vid: e.Vid, known: true, logMade: true}
		case "rmdir":
			l := sim[e.Path]
			if absent(l) {
				continue // already gone
			}
			if !l.isDir || l.isLink {
				n["kept"]++
				continue
			}
			f, ok := simDir[e.Path]
			if !ok {
				f = folder(e.Path, l)
			}
			if !f.known || !volLogFolderSeen(f.vid, e.BaseVid) {
				n["kept"]++ // made again since, or not known: the merge's
				continue
			}
			st := volNSStep{e: e, kind: 'R'}
			if f.logMade {
				st.dirVid, st.dirIno = f.vid, l.ino
			}
			steps = append(steps, st)
			sim[e.Path] = volLocal{}
			simCur[e.Path] = ""
			delete(simDir, e.Path)
		default:
			n["skipped"]++
		}
	}
	return steps, n
}

// volLogFolderSeen reports whether the folder a mount holds at version v is
// one a writer whose base had it at version base removed: the same version,
// or one no newer (the mount's own vid from an earlier commit, when only its
// times moved). As the merge decides it (volimg R10). A writer that sent no
// base version removed whatever was there, as before.
func volLogFolderSeen(v, base string) bool {
	if v == base || base == "" {
		return true
	}
	bv, err := volimg.ParseULID(base)
	if err != nil {
		return true
	}
	cv, err := volimg.ParseULID(v)
	if err != nil {
		return false
	}
	return !volimg.VidAfter(cv, bv)
}

// volLogFolderOf is the version of the folder the guest holds at p, when
// this mount knows it by its inode: the one a sync or the log made there
// and no commit has indexed yet (copied: vold's records of it), or the
// mount's commit's (mIdx), while the guest still has that same folder. A
// folder the guest made itself, or made again, is neither.
func volLogFolderOf(ctx context.Context, copied map[string]vold.AdoptEntry, mIdx *volimg.Index, p string, local volLocal) volNSFolder {
	if !local.exists || !local.isDir || local.isLink || local.ino == 0 {
		return volNSFolder{}
	}
	var f volNSFolder
	// A record names its folder by inode number only: one the guest
	// removed and made again under the same number while the record lives
	// still reads as the log's. The inode generation would tell them apart,
	// but only the index has it (pt-volfs reads it from the image); the
	// guest's stat does not report it.
	if r, ok := copied[p]; ok && r.Dir && !r.Gone && r.Ino == local.ino {
		f = volNSFolder{vid: r.Vid, known: true, logMade: true}
	}
	// The mount's commit's version, when it is the same folder and newer
	// than the record (a record can outlive the version it names).
	if e, ok, err := mIdx.Lookup(ctx, p); err == nil && ok && e.Type == volimg.TypeDir && e.Ino == local.ino {
		v := volimg.VidString(e.Vid)
		switch {
		case volSameCommittedFolder(e, local):
			if !f.known || volLogVidNewer(v, f.vid) {
				f = volNSFolder{vid: v, known: true}
			}
		case f.known && volLogVidNewer(v, f.vid):
			// The commit holds a newer folder under this inode than the
			// record names, and the guest's is not that one as committed
			// either: the record's folder was removed and a folder made again
			// under its number (or head's newer one taken in its place) since
			// the record. Matched by the number alone, the record read a
			// writer's late rmdir of the old version as one of this folder,
			// and the removal went on to head in this mount's next commit,
			// taking the folder from every mount, its writer's too. Not known:
			// the merge decides.
			return volNSFolder{}
		}
	}
	return f
}

// volSameCommittedFolder reports whether the guest's folder (same inode
// number) is still the one the mount's commit indexed as e. The number alone
// does not say so: ext4 hands a removed folder's inode to the next one made,
// so a folder the guest removed and made again read as the commit's folder
// at its old version, and a writer's late rmdir of that version (or another
// mount's) removed the new one. The ctime does: every change of the folder
// moves it and a mkdir sets it anew, so unequal (when both are known) it is
// not the committed folder, or not as committed, and the removal is left to
// the merge, as a file's delete is when the guest's copy is not its base.
func volSameCommittedFolder(e *volimg.Entry, local volLocal) bool {
	return e.CtimeNs == 0 || local.ctimeNs == 0 || e.CtimeNs == local.ctimeNs
}

// volLogVidNewer reports whether version a was made after version b.
func volLogVidNewer(a, b string) bool {
	av, err := volimg.ParseULID(a)
	if err != nil {
		return false
	}
	bv, err := volimg.ParseULID(b)
	if err != nil {
		return false
	}
	return volimg.VidAfter(av, bv)
}

// volNSScript runs planned steps in order, each guarded in place. The moves
// only where the agent cannot (runNSSteps).
//
// A move to a name that is free goes by way of the name aside. src gets that one,
// and if it does not, nothing has changed. From there the file is linked to dst,
// which a file that a program puts there after the guard refuses: then it goes
// back, if src is still free. Nothing is overwritten, and the file always has
// one of the three names. A move over a file is an mv: what a program writes to
// that file after the guard is lost.
//
//	M src dst expSrc expDst aside
//	                         move src to dst if src is still expSrc and
//	                         dst still expDst (MISSING: absent), in a folder
//	K path mode owner        make the folder if path is absent, in a folder;
//	                         owner "-" keeps the agent's
//	R path                   remove the folder if it is one and empty
//
// One line per step: OK (K: "OK <stat of the folder>", M: "OK <ctime before the
// mv>|<stat after it, with the ctime>") or KEPT.
const volNSScript = `
st() { stat -c '%s|%i|%F|%y' -- "$1" 2>/dev/null || echo MISSING; }
dirok() { [ -d "$1" ] && [ ! -L "$1" ]; }
absent() { [ ! -e "$1" ] && [ ! -L "$1" ]; }
link() {
  ln -- "$a" "$1" 2>/dev/null || return 1
  if [ -d "$1" ]; then rm -f -- "$1/${a##*/}"; return 1; fi
  rm -f -- "$a"
}
move() {
  if [ "$ed" != MISSING ]; then mv -f -- "$s" "$d"; return; fi
  absent "$a" || return 1
  mv -n -- "$s" "$a" 2>/dev/null
  if absent "$a"; then return 1; fi
  link "$d" && return 0
  link "$s" || { absent "$s" && mv -n -- "$a" "$s"; } # a folder by now: no link can be made
  return 1
}
while [ $# -gt 0 ]; do
  op=$1; shift
  case $op in
  M) s=$1; d=$2; es=$3; ed=$4; a=$5; shift 5
     if [ "$ed" = MISSING ]; then absent "$d"; else [ "$(st "$d")" = "$ed" ]; fi
     if [ $? = 0 ] && l=$(stat -c '%s|%i|%F|%y|%z' -- "$s" 2>/dev/null) && [ "${l%|*}" = "$es" ] && dirok "${d%/*}" && move; then
       echo "OK ${l##*|}|$(stat -c '%s|%i|%F|%y|%z' -- "$d" 2>/dev/null)"
     else echo KEPT; fi ;;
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

// volNSAside is the name beside p that a moved file has for a moment. What is
// left there when the guest is cut off reads as a conflict copy.
func volNSAside(p string) string {
	base := volimg.BaseOf(p)
	return volimg.Join(volimg.ParentOf(p), strings.ToValidUTF8(base[:min(len(base), 200)], "")+" ("+volSwapLabel()+")")
}

// volNSArgs is the script's argument list for steps; dirs gives a mkdir's
// mode and owner.
func volNSArgs(abs func(string) string, steps []volNSStep, dirs map[string]*volimg.Entry) []string {
	args := []string{"sh", "-c", volNSScript, "sh"}
	for _, s := range steps {
		switch s.kind {
		case 'M':
			args = append(args, "M", abs(s.e.SrcPath), abs(s.e.Path), s.expSrc, s.expDst, abs(volNSAside(s.e.Path)))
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

// volNSKeptFolder is the record a removal the guest refused leaves for a
// folder the log made: the writer's folder again. The removal was recorded
// as gone before it ran; left so, the folder (still there, something in
// it) matched no record, and the next commit indexed it as this mount's own
// new folder, absent from its base: the merge brought it back at head after
// its writer had removed it.
func volNSKeptFolder(s volNSStep, now time.Time) (vold.AdoptEntry, bool) {
	if s.kind != 'R' || s.dirVid == "" {
		return vold.AdoptEntry{}, false
	}
	a := vold.AdoptEntry{Path: s.e.Path, Vid: s.dirVid, Dir: true, Ino: s.dirIno, LogAt: now.UnixMilli()}
	if s.dirIno == 0 {
		a.Pending = true // made in this run: matched as a folder by type
	}
	return a, true
}

// unmade are the records of a step's paths when the guest did not make it: what
// it would have taken away or replaced is still the version it was, and nothing
// came to a path that it would have filled. Left as recorded ahead, a program's
// delete of the first, however much later, read as the writer's and never got to
// head, and so did its own move of that file to a path still free. A file that
// was not replaced would go back to head as this mount's own, if its copy was
// not in a commit yet.
func (s volNSStep) unmade(now time.Time) []vold.AdoptEntry {
	if r, ok := volNSKeptFolder(s, now); ok {
		return []vold.AdoptEntry{r}
	}
	still := func(p, vid string, f *volSwapStamp) vold.AdoptEntry {
		if f == nil {
			return vold.AdoptEntry{Path: p, Size: -1, LogAt: now.UnixMilli()} // no file is like it
		}
		return vold.AdoptEntry{Path: p, Vid: vid, Size: f.Size, MtimeMs: time.Unix(0, f.MtimeNs).UnixMilli(), Ino: f.Ino, CtimeNs: f.CtimeNs, LogAt: now.UnixMilli()}
	}
	recs := []vold.AdoptEntry{still(s.e.Path, s.e.BaseVid, s.dst)}
	if s.kind == 'M' {
		recs = append(recs, still(s.e.SrcPath, s.e.SrcBaseVid, s.src))
	}
	return recs
}

// volNSMadeRecords are the records a chunk's answers leave, one per path,
// written after the guest ran it (still under its hold) where they differ from
// the ones made ahead: a folder it made, by the inode the mkdir reported, a
// file it moved, by its ctime there, and the paths of a step it did not make
// (unmade), as the chunks before left them (left). The last step that was made
// at a path decides: a folder the chunk made and a later step removed is gone.
// Recorded by inode after that removal, it read as the log's folder still in
// place, so a mount whose commit held an earlier folder there (removed, made
// again and removed in one run) committed that folder's removal with nothing
// to say it was another mount's, and sent it to the log as its own rmdir.
func volNSMadeRecords(steps []volNSStep, lines []string, now time.Time, left map[string]vold.AdoptEntry) []vold.AdoptEntry {
	var out []vold.AdoptEntry
	put := func(r vold.AdoptEntry, made bool) {
		if i := slices.IndexFunc(out, func(o vold.AdoptEntry) bool { return o.Path == r.Path }); i < 0 {
			out = append(out, r)
		} else if made {
			out[i] = r
		}
	}
	for i, l := range lines {
		tag, rest, _ := strings.Cut(l, " ")
		if tag != "OK" {
			for _, r := range steps[i].unmade(now) {
				if l, ok := left[r.Path]; ok {
					r = l
				}
				put(r, false)
			}
			continue
		}
		for _, r := range volNSRecords(steps[i:i+1], now.UnixMilli()) {
			if _, _, ino, ok := volParseStatLine(rest); r.Pending && ok {
				r.Pending, r.Ino = false, ino
			} else if !r.Gone && !r.Dir {
				r.CtimeNs, _ = strconv.ParseInt(rest, 10, 64)
			}
			put(r, true)
		}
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
			} else {
				we = volLogWriterEntry(ctx, src.idx, e)
			}
			ok := we != nil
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
	// Folders a sync or the log made that no commit has indexed yet: the
	// unsettled adoption records (kept until a commit settles them), and
	// the log's own records of the last minute (they may be newer).
	copied := map[string]vold.AdoptEntry{}
	if recs, err := a.c.AdoptedFolders(ctx, a.mountID, a.gen); err == nil {
		for _, r := range recs {
			copied[r.Path] = r
		}
	}
	for _, r := range mi.LogApplied {
		if r.Dir && !r.Gone {
			copied[r.Path] = r
		}
	}
	steps, pn := volLogPlanNS(run, locals, func(p string, l volLocal) (string, bool) {
		return volLogCurOf(ctx, a.mountID, mIdx, done, p, l)
	}, func(p string, l volLocal) volNSFolder {
		return volLogFolderOf(ctx, copied, mIdx, p, l)
	})
	for k, v := range pn {
		n[k] += v
	}
	if len(steps) == 0 {
		return nil
	}

	// A chunk of steps at a time, in order: commits are held from a chunk's
	// records to the ones its answers leave.
	notes, left := map[string]volLogRec{}, map[string]vold.AdoptEntry{}
	defer func() { volLogNote(a.mountID, notes) }()
	for len(steps) > 0 {
		n := volNSChunkOf(steps)
		volNSSinceMoved(steps[:n], left)
		if err := a.runNS(ctx, steps[:n], dirs, done, notes, left); err != nil {
			return err
		}
		steps = steps[n:]
	}
	return nil
}

// volNSChunk bounds one guest exec's steps (its argument list).
const volNSChunk = 200

// volNSChunkOf is how many of steps go in one chunk. It ends before a step on a
// path that a move of the chunk fills: there is one record ahead for a path, so
// of two files that may be there, one would match none, and go back as this
// mount's change. That matters when the guest does not answer.
func volNSChunkOf(steps []volNSStep) int {
	filled := map[string]bool{}
	for i, s := range steps {
		if i == volNSChunk || filled[s.e.Path] || filled[s.e.SrcPath] {
			return i
		}
		if s.kind == 'M' {
			filled[s.e.Path] = true
		}
	}
	return len(steps)
}

// volNSSinceMoved has steps expect the files that the chunks before them moved
// with the ctime each got there (left). A program can have written to one
// since, and set its mtime back: that is a new version, which no step takes. One
// it wrote to right away has volSwapTouched, so it is no step's either.
func volNSSinceMoved(steps []volNSStep, left map[string]vold.AdoptEntry) {
	since := func(f *volSwapStamp, p string) {
		if f != nil && f.CtimeNs == 0 && left[p].Ino == f.Ino { // else the move was not made
			f.CtimeNs = left[p].CtimeNs
		}
	}
	for _, s := range steps {
		since(s.src, s.e.SrcPath)
		since(s.dst, s.e.Path)
	}
}

// runNS records, runs and notes one chunk of planned steps.
func (a *volLogApplier) runNS(ctx context.Context, steps []volNSStep,
	dirs map[string]*volimg.Entry, done map[string]volSyncedFile, notes map[string]volLogRec, left map[string]vold.AdoptEntry) error {
	n, c, g, mountID, gen := a.n, a.c, a.g, a.mountID, a.gen
	release, err := a.hold(ctx)
	if err != nil {
		return err
	}
	defer release()
	now := time.Now()
	recs := volNSRecords(steps, now.UnixMilli())
	record := func(ctx context.Context, take func(context.Context, string, int, []vold.AdoptEntry) error, recs []vold.AdoptEntry, d time.Duration) error {
		if len(recs) == 0 {
			return nil
		}
		ctx, cancel := context.WithTimeout(ctx, d)
		defer cancel()
		return take(ctx, mountID, gen, recs)
	}
	var lines []string
	stepErr := record(ctx, c.Adopt, recs, a.held.left())
	if stepErr != nil {
		stepErr = fmt.Errorf("%w: record moves: %w", errVolNotAsked, stepErr)
	} else {
		lines, stepErr = g.runNSSteps(ctx, steps, dirs)
	}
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
			delete(done, s.e.Path)
			if ctimeNs, _ := strconv.ParseInt(rest, 10, 64); ctimeNs != volSwapTouched {
				done[s.e.Path] = volSyncedFile{vid: vid(s.e.Vid), raw: s.expSrc}
			}
			delete(done, s.e.SrcPath)
			notes[s.e.SrcPath] = volLogRec{op: "del", vid: vid(s.e.SrcBaseVid), at: now}
			notes[s.e.Path] = volLogRec{op: "put", vid: vid(s.e.Vid), at: now}
		case 'K':
			notes[s.e.Path] = volLogRec{op: "put", vid: vid(s.e.Vid), at: now}
		case 'R':
			notes[s.e.Path] = volLogRec{op: "del", vid: vid(s.e.BaseVid), at: now}
		}
	}
	for errors.Is(stepErr, errVolNotAsked) && len(lines) < len(steps) {
		lines = append(lines, "KEPT") // nor made
	}
	var again, placed, unlike []vold.AdoptEntry
	for _, r := range volNSMadeRecords(steps, lines, now, left) {
		left[r.Path] = r
		ahead := r
		ahead.CtimeNs = 0
		if !slices.Contains(recs, ahead) {
			again = append(again, r)
		}
		if !r.Gone && !r.Dir && r.Size >= 0 {
			placed = append(placed, r)
			unlike = append(unlike, vold.AdoptEntry{Path: r.Path, Size: -1})
		}
	}
	// Also when the run was given up meanwhile, but only under the hold, of
	// which each call gets its part: after it, a commit may have settled the
	// records, and newer ones be there. Placed can come later too, as it marks
	// no other copy than these. Without it, a program's edit that keeps size
	// and mtime would read as the writer's file, so then the records are to be
	// like no file. If a call fails, the steps are planned again.
	ctx = context.WithoutCancel(ctx)
	part := func() time.Duration { return a.held.within(volLogHoldLease, time.Second) }
	err = record(ctx, c.Adopt, again, part()/3)
	if e := record(ctx, c.Placed, placed, max(part()/2, time.Second)); e != nil {
		err = errors.Join(err, e, record(ctx, c.Adopt, unlike, part()))
	}
	if err != nil {
		err = fmt.Errorf("logapply: record what was moved: %w", err)
	}
	return errors.Join(stepErr, err)
}

// runNSSteps has the guest run steps, in order, and gives a line for each as
// volNSScript does, but "OK <ctime>" for a move. On an error, for those before
// it. No call starts late in the hold of the commits: it could outlast it, or
// leave no time to correct the records.
func (g volGuestFS) runNSSteps(ctx context.Context, steps []volNSStep, dirs map[string]*volimg.Entry) ([]string, error) {
	var lines []string
	for len(steps) > 0 {
		if left := g.held.left(); left < volSwapTimeout {
			return lines, fmt.Errorf("%w: %d steps left, and %s for them", errVolNotAsked, len(steps), left)
		}
		swaps := func(s volNSStep) bool { return g.move && s.kind == 'M' }
		n, run := 1, g.nsScript
		for n < len(steps) && swaps(steps[n]) == swaps(steps[0]) {
			n++
		}
		if swaps(steps[0]) {
			run = g.nsMoves
		}
		l, err := run(ctx, steps[:n], dirs)
		if errors.Is(err, errVolNoSwap) {
			g.move = false
			continue
		} else if err != nil {
			return lines, err
		}
		lines, steps = append(lines, l...), steps[n:]
	}
	return lines, nil
}

// nsScript runs steps with volNSScript. All of the call, the dial too, ends 3 s
// before the hold of the commits may lapse, so that the records can still be
// corrected. A move's line gets the ctime as swap_files gives it. A program can
// have written to the file and set its mtime back: that is seen by the ctime,
// but not between the mv and the stat after it.
func (g volGuestFS) nsScript(ctx context.Context, steps []volNSStep, dirs map[string]*volimg.Entry) ([]string, error) {
	d := g.held.within(10*time.Second, volSwapAfter)
	if d < time.Millisecond { // the agent takes 0 for no limit given
		return nil, fmt.Errorf("%w: %d steps left, and %s for them", errVolNotAsked, len(steps), d)
	}
	ctx, cancel := context.WithTimeout(ctx, d+2*time.Second)
	defer cancel()
	res, err := g.call(ctx, volGuestFileReq{Op: "exec", Cmd: volNSArgs(g.abs, steps, dirs), TimeoutMs: int(d.Milliseconds())}, nil, d+2*time.Second)
	if err != nil {
		g.held.unanswered(err)
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(res.Stdout, "\n"), "\n")
	if res.ExitCode != 0 || len(lines) != len(steps) {
		return nil, fmt.Errorf("guest log batch: exit %d, %d of %d answers: %s", res.ExitCode, len(lines), len(steps), strings.TrimSpace(res.Stderr))
	}
	for i, s := range steps {
		if at, ok := strings.CutPrefix(lines[i], "OK "); ok && s.kind == 'M' {
			was, is, _ := strings.Cut(at, "|")
			l := volParseLocal(is)
			if l.ctimeNs == 0 || l.raw != s.expSrc || s.src.CtimeNs != 0 && volParseLocal(s.expSrc+"|"+was).ctimeNs != s.src.CtimeNs {
				l.ctimeNs = volSwapTouched // not the file the step is about, as far as anyone can tell
			}
			lines[i] = fmt.Sprintf("OK %d", l.ctimeNs)
		}
	}
	return lines, nil
}

// nsMoves is nsScript for moves, through swap_files. One that is to be tried
// again counts as refused: the next volume.sync brings the result.
func (g volGuestFS) nsMoves(ctx context.Context, steps []volNSStep, _ map[string]*volimg.Entry) ([]string, error) {
	files := make([]volSwapReq, len(steps))
	for i, s := range steps {
		files[i] = volSwapReq{Path: g.abs(s.e.Path), Tmp: g.abs(s.e.SrcPath), Move: true, Staged: s.src, Expect: s.dst}
	}
	res, err := g.swapFiles(ctx, files)
	lines := make([]string, len(res))
	for i, a := range res {
		if lines[i] = "KEPT"; a.done {
			lines[i] = fmt.Sprintf("OK %d", a.ctimeNs)
		}
	}
	return lines, err
}
