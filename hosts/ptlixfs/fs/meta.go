package fs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"sort"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/ptlixfs/client"
)

// The sidecar.
//
// Lix models a file as a row: (id, path, directory_id, name, content). That is
// the whole of it. Everything else POSIX requires — the mode bits, the owner,
// the symlink target, the hard-link group, the extended attributes, the mtime
// the caller chose rather than the one the commit happened at — has nowhere to
// live in that row. ptlixfs keeps it in one JSON object stored as a tracked
// lix_file at /.ptlixfs/meta.json, so it is versioned and travels with Lix
// history exactly like the data does.
//
// The cost of one object: every metadata change rewrites the whole sidecar.
// That is why writes are debounced (see MetaStore). The benefit: a metadata
// change and the history it belongs to cannot diverge, and a restore to an
// older commit restores the modes with the data.
//
// The honest limit: the sidecar is NOT updated in the same Lix commit as the
// data write it describes. A crash between the two leaves a file whose content
// is new and whose mode is old. There is no multi-file transaction in the
// lixvold API to fix that with.

// MetaVersion is bumped when the on-disk shape changes incompatibly.
const MetaVersion = 1

// MetaEntry is the per-path sidecar record. Only fields that differ from the
// defaults are stored, so the object stays small for a plain tree.
type MetaEntry struct {
	// Mode is the full st_mode, type bits included. 0 means "not recorded":
	// the type then comes from the daemon's stat and the permissions from the
	// mount defaults.
	Mode uint32 `json:"mode,omitempty"`
	UID  uint32 `json:"uid,omitempty"`
	GID  uint32 `json:"gid,omitempty"`

	// Times in unix nanoseconds. 0 means "not recorded".
	AtimeNs int64 `json:"atimeNs,omitempty"`
	MtimeNs int64 `json:"mtimeNs,omitempty"`
	CtimeNs int64 `json:"ctimeNs,omitempty"`

	// Symlink holds the link target for an S_IFLNK entry. The same bytes are
	// also written to the lix_file content so the link is visible to anything
	// reading the repository without the sidecar.
	Symlink string `json:"symlink,omitempty"`

	// Xattrs: []byte marshals as base64, so arbitrary binary values survive.
	Xattrs map[string][]byte `json:"xattrs,omitempty"`

	// LinkGroup names the hard-link group this path belongs to, if any.
	LinkGroup string `json:"linkGroup,omitempty"`

	// Ino pins the inode number so it survives remounts and is shared by every
	// member of a hard-link group.
	Ino uint64 `json:"ino,omitempty"`
}

func (e MetaEntry) clone() MetaEntry {
	if e.Xattrs != nil {
		x := make(map[string][]byte, len(e.Xattrs))
		for k, v := range e.Xattrs {
			cp := make([]byte, len(v))
			copy(cp, v)
			x[k] = cp
		}
		e.Xattrs = x
	}
	return e
}

func (e MetaEntry) isZero() bool {
	return e.Mode == 0 && e.UID == 0 && e.GID == 0 &&
		e.AtimeNs == 0 && e.MtimeNs == 0 && e.CtimeNs == 0 &&
		e.Symlink == "" && len(e.Xattrs) == 0 && e.LinkGroup == "" && e.Ino == 0
}

// LinkGroup is an emulated hard-link group: several paths that POSIX callers
// believe share one inode.
//
// What is real: they share an inode number and an st_nlink, and a flush of one
// member fans the content out to every other member.
// What is NOT real: Lix has no second name for a row. The members are separate
// lix_file rows with separate content. See the README — this is an emulation
// with a visible propagation window, not a hard link.
type LinkGroup struct {
	Ino     uint64   `json:"ino"`
	Members []string `json:"members"`
}

// Meta is the whole sidecar document.
type Meta struct {
	Version int                  `json:"version"`
	NextIno uint64               `json:"nextIno"`
	Entries map[string]MetaEntry `json:"entries"`
	Groups  map[string]LinkGroup `json:"groups,omitempty"`
}

// NewMeta returns an empty sidecar.
func NewMeta() *Meta {
	return &Meta{
		Version: MetaVersion,
		NextIno: firstDynamicIno,
		Entries: map[string]MetaEntry{},
		Groups:  map[string]LinkGroup{},
	}
}

// firstDynamicIno keeps explicitly allocated inodes out of the hashed range so
// an allocated ino can never collide with a hashed one.
const firstDynamicIno = 1 << 62

// ErrMetaVersion is returned by DecodeMeta for a sidecar written by a newer
// ptlixfs. We refuse rather than silently drop fields we do not understand.
var ErrMetaVersion = errors.New("ptlixfs: sidecar written by a newer version")

// DecodeMeta parses the sidecar. An empty input is an empty (valid) sidecar,
// which is what a freshly created volume has.
func DecodeMeta(b []byte) (*Meta, error) {
	if len(b) == 0 {
		return NewMeta(), nil
	}
	var m Meta
	if err := json.Unmarshal(b, &m); err != nil {
		return nil, fmt.Errorf("decode sidecar: %w", err)
	}
	if m.Version > MetaVersion {
		return nil, fmt.Errorf("%w: %d > %d", ErrMetaVersion, m.Version, MetaVersion)
	}
	if m.Entries == nil {
		m.Entries = map[string]MetaEntry{}
	}
	if m.Groups == nil {
		m.Groups = map[string]LinkGroup{}
	}
	if m.Version == 0 {
		m.Version = MetaVersion
	}
	if m.NextIno < firstDynamicIno {
		m.NextIno = firstDynamicIno
	}
	return &m, nil
}

// EncodeMeta serialises the sidecar deterministically: encoding/json sorts map
// keys, and we sort group members, so an unchanged tree re-encodes byte for
// byte and does not create a pointless Lix commit.
func EncodeMeta(m *Meta) ([]byte, error) {
	if m == nil {
		m = NewMeta()
	}
	out := Meta{
		Version: MetaVersion,
		NextIno: m.NextIno,
		Entries: make(map[string]MetaEntry, len(m.Entries)),
		Groups:  make(map[string]LinkGroup, len(m.Groups)),
	}
	for k, v := range m.Entries {
		if v.isZero() {
			continue
		}
		out.Entries[k] = v
	}
	for k, g := range m.Groups {
		if len(g.Members) == 0 {
			continue
		}
		mem := append([]string(nil), g.Members...)
		sort.Strings(mem)
		out.Groups[k] = LinkGroup{Ino: g.Ino, Members: mem}
	}
	b, err := json.MarshalIndent(&out, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

// HashIno derives a stable inode number for a path with no sidecar entry.
// The value is forced below firstDynamicIno so it can never collide with an
// allocated one, and forced away from 0/1 (reserved by FUSE).
func HashIno(path string) uint64 {
	h := fnv.New64a()
	_, _ = h.Write([]byte(path))
	v := h.Sum64() % (firstDynamicIno - 2)
	return v + 2
}

// ---------------------------------------------------------------- the store

// MetaStore owns the in-memory sidecar and writes it back, debounced.
//
// Every mutator takes the lock, edits, and marks dirty. A background flusher
// writes the whole object at most once per `debounce`, and always within
// `maxDelay` of the first unflushed change, so a steady stream of chmods
// cannot starve the write-back forever.
type MetaStore struct {
	cl       *client.Client
	debounce time.Duration
	maxDelay time.Duration
	logf     func(string, ...any)

	mu       sync.Mutex
	m        *Meta
	dirty    bool
	firstDir time.Time
	// flushing serialises write-back so two flushes cannot interleave and
	// leave the older bytes last.
	flushMu sync.Mutex

	wake   chan struct{}
	closed chan struct{}
	once   sync.Once
	wg     sync.WaitGroup
}

// NewMetaStore builds a store. Call Load before use and Close at unmount.
func NewMetaStore(cl *client.Client, debounce, maxDelay time.Duration, logf func(string, ...any)) *MetaStore {
	if debounce <= 0 {
		debounce = 250 * time.Millisecond
	}
	if maxDelay <= 0 {
		maxDelay = 2 * time.Second
	}
	return &MetaStore{
		cl: cl, debounce: debounce, maxDelay: maxDelay, logf: logf,
		m:      NewMeta(),
		wake:   make(chan struct{}, 1),
		closed: make(chan struct{}),
	}
}

// Load reads the sidecar from the volume. A missing sidecar is not an error.
func (s *MetaStore) Load(ctx context.Context) error {
	b, _, err := s.cl.Get(ctx, MetaPath)
	if err != nil {
		if errors.Is(err, client.ErrNotFound) {
			s.mu.Lock()
			s.m = NewMeta()
			s.mu.Unlock()
			return nil
		}
		return err
	}
	m, err := DecodeMeta(b)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.m = m
	s.mu.Unlock()
	return nil
}

// Start launches the debounced flusher.
func (s *MetaStore) Start() {
	s.wg.Add(1)
	go s.loop()
}

func (s *MetaStore) loop() {
	defer s.wg.Done()
	t := time.NewTimer(time.Hour)
	if !t.Stop() {
		<-t.C
	}
	for {
		select {
		case <-s.closed:
			return
		case <-s.wake:
			// Coalesce: wait `debounce` quiet, but never past maxDelay.
			s.mu.Lock()
			first := s.firstDir
			s.mu.Unlock()
			deadline := first.Add(s.maxDelay)
			for {
				d := s.debounce
				if rem := time.Until(deadline); rem < d {
					d = rem
				}
				if d < 0 {
					d = 0
				}
				t.Reset(d)
				select {
				case <-s.closed:
					if !t.Stop() {
						select {
						case <-t.C:
						default:
						}
					}
					return
				case <-s.wake:
					if !t.Stop() {
						select {
						case <-t.C:
						default:
						}
					}
					continue // more changes arrived; extend the quiet window
				case <-t.C:
				}
				break
			}
			if err := s.Flush(context.Background()); err != nil && s.logf != nil {
				s.logf("ptlixfs: sidecar write-back failed: %v", err)
			}
		}
	}
}

// Close stops the flusher after one final synchronous flush.
func (s *MetaStore) Close(ctx context.Context) error {
	var err error
	s.once.Do(func() {
		close(s.closed)
		s.wg.Wait()
		err = s.Flush(ctx)
	})
	return err
}

func (s *MetaStore) markDirty() {
	// caller holds s.mu
	if !s.dirty {
		s.dirty = true
		s.firstDir = time.Now()
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// Flush writes the sidecar back now, if it changed.
func (s *MetaStore) Flush(ctx context.Context) error {
	s.flushMu.Lock()
	defer s.flushMu.Unlock()

	s.mu.Lock()
	if !s.dirty {
		s.mu.Unlock()
		return nil
	}
	b, err := EncodeMeta(s.m)
	if err != nil {
		s.mu.Unlock()
		return err
	}
	s.dirty = false
	s.mu.Unlock()

	if _, err := s.cl.Put(ctx, MetaPath, b); err != nil {
		// Put it back on the dirty list; the change is still only in memory.
		s.mu.Lock()
		s.markDirty()
		s.mu.Unlock()
		return err
	}
	return nil
}

// Get returns a copy of the entry for path, and whether one existed.
func (s *MetaStore) Get(path string) (MetaEntry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m.Entries[path]
	return e.clone(), ok
}

// Update applies fn to the entry for path (an empty entry if there is none)
// and stores the result.
func (s *MetaStore) Update(path string, fn func(*MetaEntry)) MetaEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.m.Entries[path]
	fn(&e)
	if e.isZero() {
		delete(s.m.Entries, path)
	} else {
		s.m.Entries[path] = e
	}
	s.markDirty()
	return e.clone()
}

// Ino returns the inode number for a path, allocating and recording one if the
// path has no entry yet is part of nothing. Paths with no record at all get a
// hashed ino and no sidecar write (so a read-only traversal stays read-only).
func (s *MetaStore) Ino(path string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e, ok := s.m.Entries[path]; ok && e.Ino != 0 {
		return e.Ino
	}
	return HashIno(path)
}

// AllocIno allocates and records a fresh inode number for path.
func (s *MetaStore) AllocIno(path string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if e, ok := s.m.Entries[path]; ok && e.Ino != 0 {
		return e.Ino
	}
	if s.m.NextIno < firstDynamicIno {
		s.m.NextIno = firstDynamicIno
	}
	ino := s.m.NextIno
	s.m.NextIno++
	e := s.m.Entries[path]
	e.Ino = ino
	s.m.Entries[path] = e
	s.markDirty()
	return ino
}

// Remove drops the entry for path and detaches it from any link group.
// It returns the group's remaining members (nil if it was not in one).
func (s *MetaStore) Remove(path string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m.Entries[path]
	delete(s.m.Entries, path)
	s.markDirty()
	if !ok || e.LinkGroup == "" {
		return nil
	}
	g, ok := s.m.Groups[e.LinkGroup]
	if !ok {
		return nil
	}
	rest := g.Members[:0]
	for _, mem := range g.Members {
		if mem != path {
			rest = append(rest, mem)
		}
	}
	g.Members = append([]string(nil), rest...)
	if len(g.Members) <= 1 {
		// A group of one is not a group. Collapse it, keeping the ino on the
		// survivor so its inode number does not change under a running process.
		for _, mem := range g.Members {
			me := s.m.Entries[mem]
			me.LinkGroup = ""
			me.Ino = g.Ino
			s.m.Entries[mem] = me
		}
		delete(s.m.Groups, e.LinkGroup)
	} else {
		s.m.Groups[e.LinkGroup] = g
	}
	return append([]string(nil), g.Members...)
}

// RemovePrefix drops every entry at or below dir (used by a recursive rmdir).
func (s *MetaStore) RemovePrefix(dir string) {
	s.mu.Lock()
	var victims []string
	for p := range s.m.Entries {
		if HasPrefixDir(dir, p) {
			victims = append(victims, p)
		}
	}
	s.mu.Unlock()
	for _, p := range victims {
		s.Remove(p)
	}
}

// Rename moves the sidecar entry, keeping the inode number and any link-group
// membership with it. Any entry under `from` (a directory rename) moves too.
func (s *MetaStore) Rename(from, to string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var moved [][2]string
	for p := range s.m.Entries {
		if HasPrefixDir(from, p) {
			moved = append(moved, [2]string{p, to + p[len(from):]})
		}
	}
	for _, mv := range moved {
		e := s.m.Entries[mv[0]]
		delete(s.m.Entries, mv[0])
		// The destination may have existed; POSIX rename replaced it, so its
		// old metadata is gone with it.
		s.m.Entries[mv[1]] = e
		if e.LinkGroup != "" {
			if g, ok := s.m.Groups[e.LinkGroup]; ok {
				for i, mem := range g.Members {
					if mem == mv[0] {
						g.Members[i] = mv[1]
					}
				}
				s.m.Groups[e.LinkGroup] = g
			}
		}
	}
	// A rename over an existing target also destroys the target's own entry.
	if _, ok := s.m.Entries[to]; ok && len(moved) == 0 {
		delete(s.m.Entries, to)
	}
	s.markDirty()
}

// AddLink joins `newPath` to `target`'s hard-link group, creating the group if
// `target` is not in one yet. It returns the shared inode number and the full
// member list.
func (s *MetaStore) AddLink(target, newPath string) (uint64, []string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	te := s.m.Entries[target]
	gid := te.LinkGroup
	if gid == "" {
		if s.m.NextIno < firstDynamicIno {
			s.m.NextIno = firstDynamicIno
		}
		ino := te.Ino
		if ino == 0 {
			ino = s.m.NextIno
			s.m.NextIno++
		}
		gid = fmt.Sprintf("g%d", ino)
		s.m.Groups[gid] = LinkGroup{Ino: ino, Members: []string{target}}
		te.LinkGroup = gid
		te.Ino = ino
		s.m.Entries[target] = te
	}
	g := s.m.Groups[gid]
	found := false
	for _, mem := range g.Members {
		if mem == newPath {
			found = true
		}
	}
	if !found {
		g.Members = append(g.Members, newPath)
	}
	s.m.Groups[gid] = g

	ne := s.m.Entries[newPath]
	ne.LinkGroup = gid
	ne.Ino = g.Ino
	if ne.Mode == 0 {
		ne.Mode = te.Mode
	}
	if ne.UID == 0 && ne.GID == 0 {
		ne.UID, ne.GID = te.UID, te.GID
	}
	s.m.Entries[newPath] = ne
	s.markDirty()
	return g.Ino, append([]string(nil), g.Members...)
}

// LinkMembers returns every path sharing an inode with `path`, including
// `path` itself. A file in no group returns just itself.
func (s *MetaStore) LinkMembers(path string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m.Entries[path]
	if !ok || e.LinkGroup == "" {
		return []string{path}
	}
	g, ok := s.m.Groups[e.LinkGroup]
	if !ok || len(g.Members) == 0 {
		return []string{path}
	}
	return append([]string(nil), g.Members...)
}

// Nlink is the link count POSIX should report for path.
func (s *MetaStore) Nlink(path string) uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m.Entries[path]
	if !ok || e.LinkGroup == "" {
		return 1
	}
	g, ok := s.m.Groups[e.LinkGroup]
	if !ok || len(g.Members) == 0 {
		return 1
	}
	return uint32(len(g.Members))
}

// Xattr helpers ------------------------------------------------------------

// GetXattr returns one extended attribute.
func (s *MetaStore) GetXattr(path, name string) ([]byte, bool) {
	e, ok := s.Get(path)
	if !ok || e.Xattrs == nil {
		return nil, false
	}
	v, ok := e.Xattrs[name]
	return v, ok
}

// SetXattr stores one extended attribute. flags follows setxattr(2):
// XATTR_CREATE fails if it exists, XATTR_REPLACE fails if it does not.
func (s *MetaStore) SetXattr(path, name string, value []byte, flags uint32) syscall.Errno {
	const xattrCreate, xattrReplace = 1, 2
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.m.Entries[path]
	_, exists := e.Xattrs[name]
	if flags&xattrCreate != 0 && exists {
		return syscall.EEXIST
	}
	if flags&xattrReplace != 0 && !exists {
		return syscall.ENODATA
	}
	if e.Xattrs == nil {
		e.Xattrs = map[string][]byte{}
	}
	cp := make([]byte, len(value))
	copy(cp, value)
	e.Xattrs[name] = cp
	s.m.Entries[path] = e
	s.markDirty()
	return 0
}

// RemoveXattr deletes one extended attribute.
func (s *MetaStore) RemoveXattr(path, name string) syscall.Errno {
	s.mu.Lock()
	defer s.mu.Unlock()
	e, ok := s.m.Entries[path]
	if !ok || e.Xattrs == nil {
		return syscall.ENODATA
	}
	if _, ok := e.Xattrs[name]; !ok {
		return syscall.ENODATA
	}
	delete(e.Xattrs, name)
	if len(e.Xattrs) == 0 {
		e.Xattrs = nil
	}
	s.m.Entries[path] = e
	s.markDirty()
	return 0
}

// ListXattr returns the attribute names of a path, sorted.
func (s *MetaStore) ListXattr(path string) []string {
	e, ok := s.Get(path)
	if !ok || len(e.Xattrs) == 0 {
		return nil
	}
	names := make([]string, 0, len(e.Xattrs))
	for k := range e.Xattrs {
		names = append(names, k)
	}
	sort.Strings(names)
	return names
}

// Snapshot returns a deep copy, for tests and for debugging dumps.
func (s *MetaStore) Snapshot() *Meta {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := &Meta{Version: s.m.Version, NextIno: s.m.NextIno,
		Entries: make(map[string]MetaEntry, len(s.m.Entries)),
		Groups:  make(map[string]LinkGroup, len(s.m.Groups))}
	for k, v := range s.m.Entries {
		out.Entries[k] = v.clone()
	}
	for k, v := range s.m.Groups {
		out.Groups[k] = LinkGroup{Ino: v.Ino, Members: append([]string(nil), v.Members...)}
	}
	return out
}

// Children returns the sidecar-known direct children of dir. Readdir merges
// these with the daemon's listing so that entries Lix cannot represent on its
// own — an empty directory has no lix_file row — are still visible.
func (s *MetaStore) Children(dir string) map[string]MetaEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]MetaEntry{}
	for p, e := range s.m.Entries {
		if p == dir || !HasPrefixDir(dir, p) {
			continue
		}
		var rest string
		if dir == "/" {
			rest = p[1:]
		} else {
			rest = p[len(dir)+1:]
		}
		if rest == "" || containsSlash(rest) {
			continue
		}
		out[rest] = e.clone()
	}
	return out
}

func containsSlash(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '/' {
			return true
		}
	}
	return false
}
