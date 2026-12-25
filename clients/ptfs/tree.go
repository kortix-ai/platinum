package main

import (
	"path"
	"sort"
	"strings"
	"sync"
	"time"
)

// Node is one file, folder or link of the mount. Its attributes are
// guarded by its Tree's lock; read them with Tree.Attr. A Node keeps its
// inode number for life (a rename moves it, an attribute change updates
// it in place); an entry replaced by another type is a new Node.
type Node struct {
	Ino uint64

	name, path string
	typ        string // file | dir | symlink | other
	size       int64
	mtime      time.Time
	nfsTick    time.Duration
	mode       uint32 // permission bits only
	uid, gid   uint32
	version    string // a shared volume's file version ("" on block volumes)
	at         string // the stamp (or commit) the version is readable at
	target     *string
	parent     *Node
	kids       map[string]*Node
	gone       bool   // removed from the tree
	localOnly  bool   // kept on this machine only (macOS metadata files)
	local      string // stamp of the last change made here; "~" while one is pending

	wmu sync.Mutex // serializes the write-back below and its upload
	wb  *wbuf
}

// pendingStamp sorts after every real stamp (lowercase hex).
const pendingStamp = "~"

// Attr is a snapshot of a node's attributes.
type Attr struct {
	Ino      uint64
	Name     string
	Path     string
	Type     string
	Size     int64
	Mtime    time.Time
	nfsTick  time.Duration
	Mode     uint32
	UID, GID uint32
	Version  string
	At       string
	Target   *string
	Gone     bool
}

func (a Attr) IsDir() bool { return a.Type == "dir" }

// Tree is the mount's view of the volume: one listing, kept current by
// Apply (a newer listing) and by the mount's own changes.
type Tree struct {
	mu      sync.RWMutex
	Commit  string // the stamp or commit of the newest listing applied
	Root    *Node
	byPath  map[string]*Node
	byIno   map[uint64]*Node
	nextIno uint64
	tomb    map[string]string // a path removed here -> the stamp that removed it
	owner   *[2]uint32
}

// NewTree is an empty tree (a volume never written).
func NewTree() *Tree {
	t := &Tree{byPath: map[string]*Node{}, byIno: map[uint64]*Node{}, tomb: map[string]string{}, nextIno: 1}
	t.Root = &Node{Ino: 1, path: "/", typ: "dir", mode: 0o755, mtime: time.Now(), kids: map[string]*Node{}}
	t.byPath["/"] = t.Root
	t.byIno[1] = t.Root
	return t
}

// ByIno finds a node in the tree by inode number (nil once it is gone).
func (t *Tree) ByIno(ino uint64) *Node {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.byIno[ino]
}

// BuildTree turns a recursive listing into a tree.
func BuildTree(commit string, entries []Entry) *Tree {
	t := NewTree()
	t.Apply(commit, entries)
	return t
}

// SetOwner shows every node as owned by uid:gid.
func (t *Tree) SetOwner(uid, gid uint32) {
	t.mu.Lock()
	t.owner = &[2]uint32{uid, gid}
	t.mu.Unlock()
}

func cleanPath(p string) string { return path.Clean("/" + strings.TrimPrefix(p, "/")) }

// Lookup finds a node by absolute path.
func (t *Tree) Lookup(p string) *Node {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.byPath[cleanPath(p)]
}

// Child finds a direct child by name.
func (t *Tree) Child(n *Node, name string) *Node {
	t.mu.RLock()
	defer t.mu.RUnlock()
	if n.kids == nil {
		return nil
	}
	return n.kids[name]
}

// Children lists a folder's entries sorted by name.
func (t *Tree) Children(n *Node) []Attr {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make([]Attr, 0, len(n.kids))
	for _, c := range n.kids {
		out = append(out, t.attrLocked(c))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// HasChildren says whether a folder has any entry.
func (t *Tree) HasChildren(n *Node) bool {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return len(n.kids) > 0
}

// Attr snapshots a node's attributes.
func (t *Tree) Attr(n *Node) Attr {
	t.mu.RLock()
	defer t.mu.RUnlock()
	return t.attrLocked(n)
}

func (t *Tree) attrLocked(n *Node) Attr {
	a := Attr{Ino: n.Ino, Name: n.name, Path: n.path, Type: n.typ, Size: n.size, Mtime: n.mtime, nfsTick: n.nfsTick, Mode: n.mode,
		UID: n.uid, GID: n.gid, Version: n.version, At: n.at, Target: n.target, Gone: n.gone}
	if t.owner != nil {
		a.UID, a.GID = t.owner[0], t.owner[1]
	}
	return a
}

// Update changes a node's attributes under the tree's lock.
func (t *Tree) Update(n *Node, f func(n *Node)) {
	t.mu.Lock()
	f(n)
	t.mu.Unlock()
}

// Stats counts the files and their bytes.
func (t *Tree) Stats() (files int, bytes int64) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	for _, n := range t.byPath {
		if n.typ != "dir" {
			files++
			bytes += n.size
		}
	}
	return
}

func (t *Tree) newNodeLocked(parent *Node, name, typ string) *Node {
	t.nextIno++
	n := &Node{Ino: t.nextIno, name: name, path: path.Join(parent.path, name), typ: typ, parent: parent}
	if typ == "dir" {
		n.kids = map[string]*Node{}
	}
	if old := parent.kids[name]; old != nil {
		t.removeLocked(old)
	}
	parent.kids[name] = n
	t.byPath[n.path] = n
	t.byIno[n.Ino] = n
	touchDir(parent)
	return n
}

// touchDir moves a folder's mtime when its entries change: an NFS client
// trusts its cached listing of a folder until the folder's mtime moves.
func touchDir(d *Node) {
	now := time.Now()
	if !now.After(d.mtime) {
		now = d.mtime.Add(time.Microsecond)
	}
	d.mtime = now
}

// Insert adds (or replaces) parent/name, made here at stamp.
func (t *Tree) Insert(parent *Node, name, typ string, f func(n *Node)) *Node {
	t.mu.Lock()
	defer t.mu.Unlock()
	n := t.newNodeLocked(parent, name, typ)
	delete(t.tomb, n.path)
	if f != nil {
		f(n)
	}
	return n
}

// removeLocked drops n and everything below it from the tree.
func (t *Tree) removeLocked(n *Node) {
	if n.gone || n == t.Root {
		return
	}
	for _, c := range n.kids {
		t.removeLocked(c)
	}
	n.gone = true
	delete(t.byIno, n.Ino)
	if n.parent != nil && n.parent.kids[n.name] == n {
		delete(n.parent.kids, n.name)
		touchDir(n.parent)
	}
	if t.byPath[n.path] == n {
		delete(t.byPath, n.path)
	}
}

// Remove drops n (removed here at stamp): a listing older than the
// removal does not bring it back.
func (t *Tree) Remove(n *Node, stamp string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	p := n.path
	t.removeLocked(n)
	t.tomb[p] = maxStamp(t.tomb[p], stamp)
}

// Move renames n to newParent/newName (done here at stamp), replacing
// whatever was there.
func (t *Tree) Move(n, newParent *Node, newName, stamp string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	old := n.path
	if cur := newParent.kids[newName]; cur != nil && cur != n {
		t.removeLocked(cur)
	}
	delete(n.parent.kids, n.name)
	touchDir(n.parent)
	n.parent, n.name = newParent, newName
	newParent.kids[newName] = n
	touchDir(newParent)
	t.repathLocked(n, path.Join(newParent.path, newName), stamp)
	t.tomb[old] = maxStamp(t.tomb[old], stamp)
	delete(t.tomb, n.path)
	n.local = maxStamp(n.local, stamp)
}

func (t *Tree) repathLocked(n *Node, p, stamp string) {
	if t.byPath[n.path] == n {
		delete(t.byPath, n.path)
	}
	n.path = p
	t.byPath[p] = n
	if stamp != pendingStamp {
		n.at = stamp // its bytes are at the new path from the move on
	}
	// a listing older than the move must not drop it from its new path
	n.local = maxStamp(n.local, stamp)
	for _, c := range n.kids {
		t.repathLocked(c, path.Join(p, c.name), stamp)
	}
}

func maxStamp(a, b string) string {
	if a > b {
		return a
	}
	return b
}

// keepsLocal: n holds a change made here that a listing at stamp does not
// know yet (or a write still pending), so the listing must not undo it.
func (t *Tree) keepsLocal(n *Node, stamp string) bool {
	if n.local > stamp {
		return true
	}
	for _, c := range n.kids {
		if t.keepsLocal(c, stamp) {
			return true
		}
	}
	return false
}

// Change is a node a listing changed: its bytes (Content) or its entry
// (gone, or another type now at its name).
type Change struct {
	Node    *Node
	Parent  *Node
	Name    string
	Content bool
	Removed bool
}

// Apply merges a listing taken at stamp into the tree and says what it
// changed. Changes made here after stamp (or pending) win; everything else
// takes the listing's word.
func (t *Tree) Apply(stamp string, entries []Entry) []Change {
	t.mu.Lock()
	defer t.mu.Unlock()
	sort.Slice(entries, func(i, j int) bool { return entries[i].Path < entries[j].Path })
	seen := map[string]bool{"/": true}
	var out []Change
	for _, e := range entries {
		p := cleanPath(e.Path)
		if p == "/" {
			continue
		}
		seen[p] = true
		if ts, ok := t.tomb[p]; ok && ts > stamp {
			continue
		}
		parent := t.byPath[path.Dir(p)]
		if parent == nil || parent.typ != "dir" {
			continue // under a folder removed or replaced here
		}
		typ := e.Type
		if typ == "" {
			typ = "file"
		}
		n := t.byPath[p]
		if n != nil && n.local > stamp {
			continue
		}
		if n != nil && n.typ != typ {
			out = append(out, Change{Node: n, Parent: n.parent, Name: n.name, Removed: true})
			t.removeLocked(n)
			n = nil
		}
		changed := n == nil
		if n == nil {
			n = t.newNodeLocked(parent, path.Base(p), typ)
		} else if n.typ == "file" && (n.version != e.Version || n.size != e.Size || n.mtime.UnixMilli() != e.Mtime) {
			out = append(out, Change{Node: n, Parent: n.parent, Name: n.name, Content: true})
			changed = true
		}
		// The stamp a file is read at moves only when the file did: its
		// cached bytes (keyed by version, or by stamp and path where the API
		// names no version) stay good while it is unchanged.
		if changed || n.at == "" {
			n.at = stamp
		}
		// macOS NFS validates cached pages by size and mtime. The API stores
		// milliseconds. Advance only the NFS sub-millisecond part when
		// a replacement is otherwise indistinguishable to the kernel.
		if typ == "file" && n.mtime.UnixMilli() == e.Mtime {
			if n.version != e.Version && n.size == e.Size {
				n.nfsTick = (n.nfsTick + time.Microsecond) % time.Millisecond
			}
		} else {
			n.nfsTick = 0
		}
		n.size = e.Size
		if typ == "dir" {
			n.size = 0
		}
		if mt := time.UnixMilli(e.Mtime); typ != "dir" || mt.After(n.mtime) {
			n.mtime = mt // a folder's only moves forward (touchDir)
		}
		n.uid, n.gid = e.UID, e.GID
		n.version = e.Version
		switch {
		case e.Mode != nil && *e.Mode&0o1777 != 0:
			n.mode = *e.Mode & 0o1777
		case typ == "dir":
			n.mode = 0o755
		case typ == "symlink":
			n.mode = 0o777
		default:
			n.mode = 0o644
		}
		n.target = nil
		if e.SymlinkTarget != nil {
			s := *e.SymlinkTarget
			n.target = &s
		}
	}
	var stale []*Node
	for p, n := range t.byPath {
		if !seen[p] && !t.keepsLocal(n, stamp) {
			stale = append(stale, n)
		}
	}
	// parents first, so a folder's removal takes its children with it
	sort.Slice(stale, func(i, j int) bool { return stale[i].path < stale[j].path })
	for _, n := range stale {
		if !n.gone {
			out = append(out, Change{Node: n, Parent: n.parent, Name: n.name, Removed: true})
			t.removeLocked(n)
		}
	}
	for p, ts := range t.tomb {
		if ts <= stamp {
			delete(t.tomb, p)
		}
	}
	if stamp > t.Commit || t.Commit == "" {
		t.Commit = stamp
	}
	return out
}
