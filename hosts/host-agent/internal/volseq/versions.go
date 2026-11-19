package volseq

import (
	"sync"
)

// Stat records one observed filesystem object. Metadata identifies a copy for
// sync/rename guards, but cannot prove byte freshness after a guest change note.
type Stat struct {
	Exists  bool
	Type    uint32 // S_IFMT bits
	Mode    uint32 // the full st_mode
	UID     uint32
	GID     uint32
	Size    int64
	Ino     uint64
	Dev     uint64
	Nlink   uint64
	MtimeNs int64
	CtimeNs int64
}

const (
	typeMask = 0o170000
	typeReg  = 0o100000
	typeDir  = 0o040000
)

func (s Stat) IsReg() bool { return s.Exists && s.Type == typeReg }
func (s Stat) IsDir() bool { return s.Exists && s.Type == typeDir }

// Same compares structural metadata: the same inode, size and mtime, as the
// replica's syncs compare a copy (vol_sync.go's stat line). Not ctime: renaming
// a copy into place changes it. Matching stats do not prove matching file bytes.
func (s Stat) Same(o Stat) bool {
	if !s.Exists || !o.Exists {
		return s.Exists == o.Exists
	}
	return s.Type == o.Type && s.Ino == o.Ino && s.Size == o.Size && s.MtimeNs == o.MtimeNs
}

// Version is what this host last knew to be at a path: a version it made
// (the producer handed it over) or put there (the applier, or another
// host-side writer that told it), and the object it was then.
type Version struct {
	Vid string
	// Alias: the stream version a relabelled copy was (Vid is then the
	// commit's version of it). Both name what is there; the producer bases
	// its next change on the stream's, which every replica that got it
	// knows.
	Alias string
	Dir   bool
	Gone  bool // the path was removed (Vid is then the version removed)
	// Unknown: the path changed in a way the stream does not carry (it grew
	// past InlineMax, became a link, a SQLite database): until a host-side
	// writer records it again, its version here is not known.
	Unknown bool
	At      Stat
}

// base is the version a change at the path replaces, as the log knows it.
func (v Version) base() string {
	if v.Gone {
		return ""
	}
	if v.Alias != "" {
		return v.Alias
	}
	return v.Vid
}

// holds reports whether the version is (also known as) vid.
func (v Version) holds(vid string) bool {
	if v.Gone {
		return vid == ""
	}
	return vid != "" && (v.Vid == vid || v.Alias == vid)
}

// Versions is one replica's table of what is where, shared by its producer
// and its applier. Bounded: past maxVersions the oldest records go (a path
// that loses its record is looked up as the mount knows it, or not
// streamed).
type Versions struct {
	mu    sync.Mutex
	m     map[string]*versionRec
	clock uint64
}

type versionRec struct {
	Version
	at uint64
}

const maxVersions = 200_000

func NewVersions() *Versions { return &Versions{m: map[string]*versionRec{}} }

func (t *Versions) Get(p string) (Version, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	r, ok := t.m[p]
	if !ok {
		return Version{}, false
	}
	return r.Version, true
}

// watch reserves a generation even for an uncached path. A forget, eviction
// or replacement must invalidate a decision made before a blocking Adopt.
func (t *Versions) watch(p string) (Version, uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	r := t.m[p]
	if r == nil {
		t.clock++
		r = &versionRec{Version: Version{Unknown: true}, at: t.clock}
		t.m[p] = r
		if len(t.m) > maxVersions {
			t.evictLocked()
		}
	}
	return r.Version, r.at
}

func (t *Versions) unchanged(p string, generation uint64) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	r := t.m[p]
	return r != nil && r.at == generation
}

func (t *Versions) Set(p string, v Version) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.clock++
	r := t.m[p]
	if r == nil {
		r = &versionRec{}
		t.m[p] = r
	}
	r.Version, r.at = v, t.clock
	if len(t.m) > maxVersions {
		t.evictLocked()
	}
}

// Relabel records that the copy at p, which the table holds as from (a
// stream version), is vid as well: a host-side writer recorded that copy
// under vid without changing it (a commit row of the same bytes, linked to
// the stream row). The record keeps the stream version as its alias, which
// is what the stream's next change at p is based on. The record's
// generation stays: the copy did not change, so a decision made against it
// still holds. False when the table does not hold from at p (the copy the
// writer recorded is not the one here any more); the record is left alone.
func (t *Versions) Relabel(p, vid, from string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	r := t.m[p]
	if r == nil || r.Unknown || r.Gone || r.Dir || vid == "" || !r.holds(from) {
		return false
	}
	if r.Vid != vid {
		r.Version = Version{Vid: vid, Alias: r.base(), At: r.At}
	}
	return true
}

// Forget drops what is known at p.
func (t *Versions) Forget(p string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.m, p)
}

func (t *Versions) Len() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.m)
}

// evictLocked drops the oldest tenth.
func (t *Versions) evictLocked() {
	cut := t.clock - uint64(maxVersions*9/10)
	for p, r := range t.m {
		if r.at <= cut {
			delete(t.m, p)
		}
	}
}
