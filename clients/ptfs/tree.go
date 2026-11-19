package main

import (
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// Node is one file, directory or symlink of the mounted commit. The tree is
// built once at mount from one listing and never changes: a mount is pinned
// to one immutable commit, so every cache is valid forever.
type Node struct {
	Ino       uint64
	Name      string
	Path      string // "/a/b"
	Type      string // file | dir | symlink | other
	Size      int64
	Mtime     time.Time
	Mode      uint32 // permission bits only
	ModeKnown bool
	UID, GID  uint32

	mu       sync.Mutex
	target   *string
	Children []*Node // sorted by name (dirs only)
	byName   map[string]*Node
}

func (n *Node) IsDir() bool { return n.Type == "dir" }

// Child finds a direct child by name.
func (n *Node) Child(name string) *Node { return n.byName[name] }

// Tree indexes a commit's nodes.
type Tree struct {
	Commit string
	Root   *Node
	byPath map[string]*Node
	Files  int
	Bytes  int64
}

// BuildTree turns a recursive listing into a tree. Parents missing from the
// listing (never expected) are made as directories.
func BuildTree(commit string, entries []Entry) *Tree {
	t := &Tree{Commit: commit, byPath: map[string]*Node{}}
	var ino uint64 = 1
	t.Root = &Node{Ino: ino, Name: "", Path: "/", Type: "dir", Mode: 0o755, ModeKnown: true, byName: map[string]*Node{}}
	t.byPath["/"] = t.Root
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	var ensureDir func(p string) *Node
	ensureDir = func(p string) *Node {
		if n := t.byPath[p]; n != nil {
			return n
		}
		parent := ensureDir(path.Dir(p))
		ino++
		n := &Node{Ino: ino, Name: path.Base(p), Path: p, Type: "dir", Mode: 0o755, byName: map[string]*Node{}}
		parent.byName[n.Name] = n
		t.byPath[p] = n
		return n
	}
	for _, e := range entries {
		p := path.Clean("/" + strings.TrimPrefix(e.Path, "/"))
		if p == "/" {
			continue
		}
		var n *Node
		if e.Type == "dir" {
			n = ensureDir(p)
		} else {
			parent := ensureDir(path.Dir(p))
			if old := parent.byName[path.Base(p)]; old != nil {
				continue
			}
			ino++
			n = &Node{Ino: ino, Name: path.Base(p), Path: p, Type: e.Type}
			parent.byName[n.Name] = n
			t.byPath[p] = n
			t.Files++
			t.Bytes += e.Size
		}
		n.Size = e.Size
		if n.IsDir() {
			n.Size = 0
		}
		n.Mtime = time.UnixMilli(e.Mtime)
		n.UID, n.GID = e.UID, e.GID
		switch {
		case e.Mode != nil:
			n.Mode, n.ModeKnown = *e.Mode&0o7777, true
		case n.IsDir():
			n.Mode = 0o755
		case n.Type == "symlink":
			n.Mode = 0o777
		default:
			n.Mode = 0o644
		}
		if e.SymlinkTarget != nil {
			s := *e.SymlinkTarget
			n.target = &s
		}
	}
	for _, n := range t.byPath {
		if n.IsDir() {
			n.Children = make([]*Node, 0, len(n.byName))
			for _, c := range n.byName {
				n.Children = append(n.Children, c)
			}
			sort.Slice(n.Children, func(i, j int) bool { return n.Children[i].Name < n.Children[j].Name })
		}
	}
	return t
}

// Lookup finds a node by absolute path.
func (t *Tree) Lookup(p string) *Node { return t.byPath[path.Clean("/"+p)] }

// SetOwner shows every node as owned by uid:gid.
func (t *Tree) SetOwner(uid, gid uint32) {
	for _, n := range t.byPath {
		n.UID, n.GID = uid, gid
	}
}
