package volgw

import (
	"context"
	"sort"
	"strings"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The commit diff: the file-level changes between two commits of a volume,
// computed from their indexes alone (no file data is read). volimg.Diff walks
// the two indexes and skips every page they share, so the cost follows the
// size of the change, not of the volume.

// DiffMeta is one side of a change.
type DiffMeta struct {
	Nlink uint32 `json:"nlink"`
	Type  string `json:"type"`
	Size  uint64 `json:"size"`
	Mode  uint32 `json:"mode"`
	Mtime int64  `json:"mtime"` // unix ms
}

// DiffChange is one changed path. Path is the path in "to" (in "from" for a
// delete); OldPath is set for a rename.
type DiffChange struct {
	Status  string    `json:"status"` // added | modified | deleted | renamed
	Path    string    `json:"path"`
	OldPath *string   `json:"oldPath"`
	Type    string    `json:"type"`
	Before  *DiffMeta `json:"before"`
	After   *DiffMeta `json:"after"`
}

// DiffResult is one page of a diff.
type DiffResult struct {
	Conversion bool         `json:"conversion,omitempty"`
	Changes    []DiffChange `json:"changes"`
	NextCursor *string      `json:"nextCursor"`
	From       string       `json:"from"`
	To         string       `json:"to"`
}

const lostFound = "lost+found"

func diffMeta(e *volimg.Entry) *DiffMeta {
	if e == nil {
		return nil
	}
	size := e.Size
	if e.Type == volimg.TypeDir {
		size = 0
	}
	return &DiffMeta{Nlink: e.Nlink, Type: typeName(e.Type), Size: size, Mode: e.Mode & 0o7777, Mtime: e.MtimeNs / 1_000_000}
}

// hidden paths never appear in a diff: the root itself (its times move with
// every child) and the mkfs lost+found directory the files API hides too.
func hiddenDiffPath(p string) bool {
	return p == "" || volimg.IsUnder(p, lostFound)
}

// dirTouched reports whether a directory that is in both commits changed in a
// way worth reporting: its times, size and link count move whenever a child
// is added or removed, which the child's own change already says.
func dirTouched(b, m *volimg.Entry) bool {
	return b.Mode != m.Mode || b.UID != m.UID || b.GID != m.GID || !equalBytes(b.Xattrs, m.Xattrs)
}

func equalBytes(a, b []byte) bool { return string(a) == string(b) }

// extentsKey identifies a file's data by where it lives in the image. Two
// entries with the same non-empty extents are the same bytes: a move keeps
// them, a rewrite does not.
func extentsKey(e *volimg.Entry) string {
	if e.Type != volimg.TypeFile || len(e.Extents) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, x := range e.Extents {
		sb.WriteString(itoaU(x.FileOff))
		sb.WriteByte(':')
		sb.WriteString(itoaU(x.ImageOff))
		sb.WriteByte(':')
		sb.WriteString(itoaU(x.Len))
		sb.WriteByte(';')
	}
	return sb.String()
}

func itoaU(v uint64) string {
	if v == 0 {
		return "0"
	}
	var b [20]byte
	i := len(b)
	for v > 0 {
		i--
		b[i] = byte('0' + v%10)
		v /= 10
	}
	return string(b[i:])
}

type inoKey struct {
	ino  uint64
	igen uint32
	typ  uint8
}

// DiffChanges turns volimg changes into the API's: a delete and an add of the
// same object (same version id, same inode and generation, or the same file
// extents) pair into a rename; directories that only changed because their
// children did are dropped. The result is sorted by Path.
func DiffChanges(cs []volimg.Change) []DiffChange {
	var dels, adds []volimg.Change
	var mods []DiffChange
	for _, c := range cs {
		switch {
		case c.B == nil && c.M != nil:
			if !hiddenDiffPath(c.M.Path) {
				adds = append(adds, c)
			}
		case c.M == nil && c.B != nil:
			if !hiddenDiffPath(c.B.Path) {
				dels = append(dels, c)
			}
		case c.B != nil && c.M != nil:
			if hiddenDiffPath(c.Path) || c.B.SameContent(c.M) {
				continue
			}
			if c.B.Type == volimg.TypeDir && c.M.Type == volimg.TypeDir && !dirTouched(c.B, c.M) {
				continue
			}
			mods = append(mods, DiffChange{Status: "modified", Path: "/" + c.Path, Type: typeName(c.M.Type),
				Before: diffMeta(c.B), After: diffMeta(c.M)})
		}
	}

	byVid := map[[16]byte][]int{}
	byIno := map[inoKey][]int{}
	byExt := map[string][]int{}
	for i, d := range dels {
		e := d.B
		if e.Vid != ([16]byte{}) {
			byVid[e.Vid] = append(byVid[e.Vid], i)
		}
		if e.Ino != 0 && e.Igen != 0 {
			k := inoKey{e.Ino, e.Igen, e.Type}
			byIno[k] = append(byIno[k], i)
		}
		if k := extentsKey(e); k != "" {
			byExt[k] = append(byExt[k], i)
		}
	}
	used := make([]bool, len(dels))
	take := func(cands []int, typ uint8) int {
		for _, i := range cands {
			if !used[i] && dels[i].B.Type == typ {
				used[i] = true
				return i
			}
		}
		return -1
	}

	out := make([]DiffChange, 0, len(cs))
	out = append(out, mods...)
	for _, a := range adds {
		e := a.M
		j := -1
		if e.Vid != ([16]byte{}) {
			j = take(byVid[e.Vid], e.Type)
		}
		if j < 0 && e.Ino != 0 && e.Igen != 0 {
			j = take(byIno[inoKey{e.Ino, e.Igen, e.Type}], e.Type)
		}
		if j < 0 {
			if k := extentsKey(e); k != "" {
				j = take(byExt[k], e.Type)
			}
		}
		if j >= 0 {
			old := "/" + dels[j].B.Path
			out = append(out, DiffChange{Status: "renamed", Path: "/" + e.Path, OldPath: &old, Type: typeName(e.Type),
				Before: diffMeta(dels[j].B), After: diffMeta(e)})
			continue
		}
		out = append(out, DiffChange{Status: "added", Path: "/" + e.Path, Type: typeName(e.Type), After: diffMeta(e)})
	}
	for i, d := range dels {
		if used[i] {
			continue
		}
		out = append(out, DiffChange{Status: "deleted", Path: "/" + d.B.Path, Type: typeName(d.B.Type), Before: diffMeta(d.B)})
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

// PageDiff filters changes to those touching prefix (either side of a rename
// may), then returns up to limit after cursor (an API path, exclusive).
func PageDiff(all []DiffChange, prefix, cursor string, limit int) ([]DiffChange, *string) {
	if limit <= 0 || limit > 10000 {
		limit = 1000
	}
	under := func(p string) bool { return volimg.IsUnder(strings.TrimPrefix(p, "/"), prefix) }
	page := []DiffChange{}
	for _, c := range all {
		if cursor != "" && c.Path <= cursor {
			continue
		}
		if prefix != "" && !under(c.Path) && (c.OldPath == nil || !under(*c.OldPath)) {
			continue
		}
		if len(page) == limit {
			next := page[len(page)-1].Path
			return page, &next
		}
		page = append(page, c)
	}
	return page, nil
}

// conversionChanges includes mtime-only directory changes and the parent
// directories of writes. Even a file overwrite with unchanged parent
// metadata can touch the parent when it is recreated on the shared side.
func conversionChanges(ctx context.Context, to *volimg.Index, cs []volimg.Change) ([]DiffChange, error) {
	changes := DiffChanges(cs)
	seen := make(map[string]bool)
	parents := make(map[string]bool)
	for _, c := range changes {
		seen[strings.TrimPrefix(c.Path, "/")] = true
		parents[volimg.ParentOf(strings.TrimPrefix(c.Path, "/"))] = true
		if c.OldPath != nil {
			old := strings.TrimPrefix(*c.OldPath, "/")
			parents[volimg.ParentOf(old)] = true
		}
	}
	for _, c := range cs {
		if c.M != nil && c.M.Type == volimg.TypeDir && c.B != nil && c.M.MtimeNs != c.B.MtimeNs {
			parents[c.Path] = true
		}
	}
	for path := range parents {
		if hiddenDiffPath(path) || seen[path] {
			continue
		}
		e, ok, err := to.Lookup(ctx, path)
		if err != nil {
			return nil, err
		}
		if !ok || e.Type != volimg.TypeDir {
			continue
		}
		// A synthetic "added" directory requests an idempotent mkdir
		// followed by restoration of its attributes after all children.
		changes = append(changes, DiffChange{Status: "added", Path: "/" + path, Type: "dir", After: diffMeta(e)})
	}
	sort.Slice(changes, func(i, j int) bool { return changes[i].Path < changes[j].Path })
	return changes, nil
}

// DiffIndexes is the whole diff of two loaded indexes, one page of it.
func DiffIndexes(ctx context.Context, from, to *volimg.Index, prefix, cursor string, limit int) ([]DiffChange, *string, error) {
	return diffIndexes(ctx, from, to, prefix, cursor, limit, false)
}

func diffIndexes(ctx context.Context, from, to *volimg.Index, prefix, cursor string, limit int, conversion bool) ([]DiffChange, *string, error) {
	if from.Sha == to.Sha {
		return []DiffChange{}, nil, nil
	}
	if err := volimg.PrefetchDiff(ctx, from, to); err != nil {
		return nil, nil, err
	}
	cs, err := volimg.Diff(ctx, from, to)
	if err != nil {
		return nil, nil, err
	}
	var changes []DiffChange
	if conversion {
		changes, err = conversionChanges(ctx, to, cs)
		if err != nil {
			return nil, nil, err
		}
	} else {
		changes = DiffChanges(cs)
	}
	page, next := PageDiff(changes, prefix, cursor, limit)
	return page, next, nil
}

// Diff answers GET diff: the changes from one commit to another.
func (g *Gateway) Diff(ctx context.Context, org, vol string, from, to volimg.CommitRef, prefix string, limit int, cursor string, conversion bool) (*DiffResult, error) {
	if cursor != "" {
		c, err := volimg.CleanPath(cursor)
		if err != nil {
			return nil, badRequest("bad cursor")
		}
		cursor = "/" + c
	}
	fi, err := g.index(ctx, org, vol, from)
	if err != nil {
		return nil, err
	}
	ti, err := g.index(ctx, org, vol, to)
	if err != nil {
		return nil, err
	}
	page, next, err := diffIndexes(ctx, fi, ti, prefix, cursor, limit, conversion)
	if err != nil {
		return nil, err
	}
	return &DiffResult{Conversion: conversion, Changes: page, NextCursor: next, From: from.CommitID, To: to.CommitID}, nil
}
