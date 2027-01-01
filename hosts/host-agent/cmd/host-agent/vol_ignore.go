package main

// Drive-mode ignores: paths that stay on the mount that wrote them.
//
// A package install or a build inside a shared drive writes tens of thousands
// of throwaway files (node_modules, a virtualenv, bytecode caches). Synced,
// every other live mount writes each of them into its guest, one guarded
// file op at a time, and the change log drops whole commits past its size
// bound, so a small edit made next to the install waits for all of it.
//
// What is ignored, and where it is enforced:
//
//   - The commit and the merge are untouched: an ignored file is committed and
//     merged into head like any other. Head stays complete and authoritative,
//     so nothing is ever lost or brought back by a filter, the writer keeps its
//     files across its own stop and start (it reopens at head), and a mount
//     opened later starts with head's copy, as any fresh mount does.
//   - A drive sync (volume.sync) never writes, replaces or removes an ignored
//     path in a guest. The diff runs from the mount's own last commit, which
//     never gains the paths a sync skipped, so they keep showing up in the
//     diff and are applied by the first sync after they stop being ignored.
//   - The change log never carries an ignored path, and an ignored path never
//     counts toward a commit's log bound.
//
// The list: volIgnoreDefaults, then the volume's own .ptignore at its root
// (a gitignore subset: "#" comments, "!" to re-include, a trailing "/" for
// folders only, a leading or inner "/" anchors to the root, "*", "?", "[...]"
// and "**"). A folder that is ignored takes everything under it, as in git.
// The file itself, git directories (git's files move together and are synced
// whole, see volInGitDir) and SQLite sidecars apart from their database are
// never matched on their own. Read-only views and pinned mounts still get
// everything.

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"path"
	"slices"
	"strings"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volgw"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// volIgnoreFile is the volume's own list, at its root.
const volIgnoreFile = ".ptignore"

// volIgnoreDefaults are folders that only ever hold what a tool regenerates
// from files that do sync (a lockfile, requirements.txt, the sources). Build
// outputs (dist/, build/, target/) and caches (.cache/, which often holds
// downloaded model weights) are not here: those can be the data a drive is
// shared for. A .ptignore adds them, or "!node_modules/" takes a default back.
var volIgnoreDefaults = []string{"node_modules/", ".venv/", "venv/", "__pycache__/", ".next/"}

// volIgnoreMaxBytes bounds the .ptignore read; the rest is not read.
const volIgnoreMaxBytes = 64 << 10

type volIgnoreRule struct {
	neg     bool
	dirOnly bool
	// anchored: matched against the whole path from the root; otherwise
	// against each name.
	anchored bool
	segs     []string
}

type volIgnore struct{ rules []volIgnoreRule }

// volParseIgnore is the defaults followed by the file's rules (a later rule
// wins).
func volParseIgnore(text string) *volIgnore {
	ig := &volIgnore{}
	for _, l := range append(slices.Clone(volIgnoreDefaults), strings.Split(text, "\n")...) {
		if r, ok := volIgnoreLine(l); ok {
			ig.rules = append(ig.rules, r)
		}
	}
	return ig
}

func volIgnoreLine(l string) (volIgnoreRule, bool) {
	l = strings.TrimRight(l, " \t\r")
	var r volIgnoreRule
	if l == "" || strings.HasPrefix(l, "#") {
		return r, false
	}
	if strings.HasPrefix(l, "!") {
		r.neg, l = true, l[1:]
	} else if strings.HasPrefix(l, `\`) {
		l = l[1:] // \# and \! name a literal first character
	}
	if strings.HasSuffix(l, "/") {
		r.dirOnly, l = true, strings.TrimRight(l, "/")
	}
	if strings.HasPrefix(l, "/") {
		r.anchored, l = true, strings.TrimLeft(l, "/")
	}
	if strings.Contains(l, "/") {
		r.anchored = true
	}
	if l == "" {
		return r, false
	}
	for _, s := range strings.Split(l, "/") {
		if s == "" {
			continue
		}
		if s != "**" {
			if _, err := path.Match(s, ""); err != nil {
				return r, false // a malformed pattern matches nothing
			}
		}
		r.segs = append(r.segs, s)
	}
	if !r.anchored && len(r.segs) == 1 && r.segs[0] == "**" {
		return r, false
	}
	return r, len(r.segs) > 0
}

func volIgnoreSegs(pat, name []string) bool {
	for len(pat) > 0 {
		if pat[0] == "**" {
			for i := 0; i <= len(name); i++ {
				if volIgnoreSegs(pat[1:], name[i:]) {
					return true
				}
			}
			return false
		}
		if len(name) == 0 {
			return false
		}
		if ok, _ := path.Match(pat[0], name[0]); !ok {
			return false
		}
		pat, name = pat[1:], name[1:]
	}
	return len(name) == 0
}

func (r volIgnoreRule) matches(comps []string, isDir bool) bool {
	if r.dirOnly && !isDir {
		return false
	}
	if !r.anchored {
		ok, _ := path.Match(r.segs[0], comps[len(comps)-1])
		return ok
	}
	return volIgnoreSegs(r.segs, comps)
}

// ignored reports whether p (an index path: no leading "/") stays on the
// mount that wrote it. isDir is p's own type; its parents are folders.
func (ig *volIgnore) ignored(p string, isDir bool) bool {
	if ig == nil || len(ig.rules) == 0 || p == "" || p == volIgnoreFile {
		return false
	}
	if db, ok := volimg.SQLiteSidecar(p); ok {
		p, isDir = db, false // a sidecar goes with its database
	}
	comps := strings.Split(p, "/")
	for i := range comps {
		if comps[i] == ".git" {
			// A git directory goes whole: a folder above it can take it, a
			// pattern never picks files inside it.
			return false
		}
		dir := i < len(comps)-1 || isDir
		hit := false
		for _, r := range ig.rules {
			if r.matches(comps[:i+1], dir) {
				hit = !r.neg
			}
		}
		if hit {
			return true
		}
	}
	return false
}

// volIgnoreChanges drops the changes at ignored paths.
func volIgnoreChanges(changes []volimg.Change, ig *volIgnore) ([]volimg.Change, int) {
	if ig == nil {
		return changes, 0
	}
	out := changes[:0:0]
	n := 0
	for _, ch := range changes {
		dir := (ch.M != nil && ch.M.Type == volimg.TypeDir) || (ch.B != nil && ch.B.Type == volimg.TypeDir)
		if ig.ignored(ch.Path, dir) {
			n++
			continue
		}
		out = append(out, ch)
	}
	return out, n
}

// volIgnoreOps drops a commit's ops at ignored paths, before the change log
// picks from them. A removal's type is not known here: it is taken as a
// folder, so a folder-only pattern keeps it off the log too (the merge and
// the sync carry it).
func volIgnoreOps(ops []volimg.EntryOp, ig *volIgnore) []volimg.EntryOp {
	if ig == nil {
		return ops
	}
	out := make([]volimg.EntryOp, 0, len(ops))
	for _, op := range ops {
		p, dir := op.Path, true
		if op.Entry != nil {
			p, dir = op.Entry.Path, op.Entry.Type == volimg.TypeDir
		}
		if !ig.ignored(p, dir) {
			out = append(out, op)
		}
	}
	return out
}

// volIgnoreCache holds parsed lists by the .ptignore's vid.
var (
	volIgnoreMu    sync.Mutex
	volIgnoreCache = map[[16]byte]*volIgnore{}
	volIgnoreDef   = volParseIgnore("")
)

// volIgnoreOf is the list in force at idx (a commit's file index): the
// defaults, plus its .ptignore read with read when it has one. An error
// leaves the caller to sync everything.
func volIgnoreOf(ctx context.Context, idx *volimg.Index, read func(e *volimg.Entry, w *bytes.Buffer) error) (*volIgnore, error) {
	e, ok, err := idx.Lookup(ctx, volIgnoreFile)
	if err != nil {
		return nil, err
	}
	if !ok || e.Type != volimg.TypeFile {
		return volIgnoreDef, nil
	}
	volIgnoreMu.Lock()
	ig := volIgnoreCache[e.Vid]
	volIgnoreMu.Unlock()
	if ig != nil {
		return ig, nil
	}
	var b bytes.Buffer
	if err := read(e, &b); err != nil {
		return nil, fmt.Errorf("read %s: %w", volIgnoreFile, err)
	}
	ig = volParseIgnore(b.String())
	volIgnoreMu.Lock()
	if len(volIgnoreCache) >= 1024 {
		volIgnoreCache = map[[16]byte]*volIgnore{}
	}
	volIgnoreCache[e.Vid] = ig
	volIgnoreMu.Unlock()
	return ig, nil
}

// volSyncIgnored drops, from a sync's changes, the paths head's list
// ignores. A list that cannot be read ignores nothing: the sync goes on as
// if there were none.
func volSyncIgnored(ctx context.Context, sandboxID string, mi vold.MountInfo, gw *volgw.Gateway, hIdx *volimg.Index, h vold.CommitRef, changes []volimg.Change) []volimg.Change {
	ig, err := volIgnoreOf(ctx, hIdx, func(e *volimg.Entry, w *bytes.Buffer) error {
		img, err := volimg.LoadImage(ctx, gw.BlockStore(), mi.OrgID, mi.VolumeID, volimgRef(h))
		if err != nil {
			return err
		}
		return gw.Read(ctx, mi.OrgID, img, e, 0, volIgnoreMaxBytes, w)
	})
	if err != nil {
		log.Printf("[host-agent] %s: sync %s: %v; ignoring nothing", sandboxID, mi.MountID, err)
		return changes
	}
	out, n := volIgnoreChanges(changes, ig)
	if n > 0 {
		log.Printf("[host-agent] %s: sync %s: %d ignored paths left as they are", sandboxID, mi.MountID, n)
	}
	return out
}

// volIgnoreOfImage is the list in force in a commit's frozen image, for its
// change log. Unreadable, it is the defaults: the log is only a fast lane,
// and a path it leaves out goes through the merge and the sync.
func volIgnoreOfImage(ctx context.Context, fs *volimg.Volfs, img vold.ImageView) *volIgnore {
	e, err := fs.Stat(volIgnoreFile)
	if err != nil || e == nil || e.Type != volimg.TypeFile {
		return volIgnoreDef
	}
	if err := volImageGuard(ctx, img).Content(e); err != nil {
		log.Printf("[host-agent] drive log: %s: %v; using the default ignores", volIgnoreFile, err)
		return volIgnoreDef
	}
	n := int64(e.Size)
	if n > volIgnoreMaxBytes {
		n = volIgnoreMaxBytes
	}
	buf := make([]byte, n)
	for _, x := range e.Extents {
		lo, hi := int64(x.FileOff), int64(x.FileOff+x.Len)
		if lo >= n {
			continue
		}
		if hi > n {
			hi = n
		}
		if int64(x.ImageOff)+hi-lo > img.Size() {
			return volIgnoreDef // never trust an extent to lie inside the image
		}
		if err := img.ReadAt(ctx, buf[lo:hi], int64(x.ImageOff)); err != nil {
			log.Printf("[host-agent] drive log: read %s: %v; using the default ignores", volIgnoreFile, err)
			return volIgnoreDef
		}
	}
	return volParseIgnore(string(buf))
}
