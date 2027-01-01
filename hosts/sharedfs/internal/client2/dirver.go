package client2

// Directory versions. metad does not bump a parent's mtime/ctime on unlink or
// rename, and doing it would turn every directory into a write hotspot (one
// more conflicting write per namespace op). Instead this mount derives a
// version per directory from what it serves: every change to the dir's
// entries this mount applies (its own ops, local ops under a lease, every
// event from the stream, a listing reloaded from metad, a resync) moves the
// dir to a new value of a per-mount counter. A layer above validates its
// cache of a listing with one cheap getxattr:
//
//	getxattr(dir, "user.sfs.dirver") → "<mount epoch>:<n>"
//
// Equal value ⇒ the listing this mount serves has not changed. The value is
// conservative (a reload with identical content also moves it) and is only
// comparable on the same mount process (the epoch prefix changes on
// restart). It is hidden from listxattr so copies never carry it.
//
// The dir's mtime/ctime as served are also raised to the wall time of the
// latest entry change this mount saw (writer clock), so tools that compare
// stamps see changes too; the xattr is the exact signal. An explicit mtime
// set on the dir (utimes: tar restoring it after its children) is the
// newer word: it drops the raise, and entry changes captured before it
// (this mount's own ops echoed back by the stream, a remote op that
// raced it) never raise the dir again; only later ones do.

import (
	"strconv"
	"sync"
	"time"
)

const DirVerXattr = "user.sfs.dirver"

type dirVers struct {
	mu    sync.Mutex
	clock uint64
	v     map[uint64]uint64
	wall  map[uint64]int64
	set   map[uint64]int64 // dir → wall time of its last explicit mtime set (setTime)
}

func (dv *dirVers) bump(dir uint64, wall int64) {
	dv.mu.Lock()
	if dv.v == nil || len(dv.v) > 1<<20 {
		// forget everything: every dir gets a new (higher) value when read
		dv.v, dv.wall, dv.set = map[uint64]uint64{}, map[uint64]int64{}, nil
	}
	dv.clock++
	dv.v[dir] = dv.clock
	if wall > dv.wall[dir] && wall > dv.set[dir] {
		dv.wall[dir] = wall
	}
	dv.mu.Unlock()
}

func (dv *dirVers) get(dir uint64) uint64 {
	dv.mu.Lock()
	defer dv.mu.Unlock()
	if dv.v == nil {
		dv.v, dv.wall = map[uint64]uint64{}, map[uint64]int64{}
	}
	n, ok := dv.v[dir]
	if !ok {
		// never changed since this mount started serving it (or forgotten):
		// any value ≥ every earlier one is correct
		dv.clock++
		n = dv.clock
		dv.v[dir] = n
	}
	return n
}

// setTime: dir's mtime was set explicitly at wall: entry changes up to
// wall no longer raise it.
func (dv *dirVers) setTime(dir uint64, wall int64) {
	dv.mu.Lock()
	if dv.set == nil || len(dv.set) > 1<<20 {
		dv.set = map[uint64]int64{}
	}
	dv.set[dir] = wall
	delete(dv.wall, dir)
	dv.mu.Unlock()
}

func (dv *dirVers) lastWall(dir uint64) int64 {
	dv.mu.Lock()
	defer dv.mu.Unlock()
	return dv.wall[dir]
}

// all: a resync (events lost) changes every version.
func (dv *dirVers) all() {
	dv.mu.Lock()
	dv.clock++
	dv.v, dv.wall, dv.set = map[uint64]uint64{}, map[uint64]int64{}, nil
	dv.mu.Unlock()
}

func (c *Client) dirChanged(dir uint64)       { c.dvers.bump(dir, time.Now().UnixNano()) }
func (c *Client) dirChangedLocked(dir uint64) { c.dirChanged(dir) }
func (c *Client) dirChangedAt(dir uint64, wall int64) {
	if wall == 0 {
		wall = time.Now().UnixNano()
	}
	c.dvers.bump(dir, wall)
}
func (c *Client) dirLoaded(dir uint64) { c.dvers.bump(dir, 0) }

// DirVersion is the value of the user.sfs.dirver xattr of dir.
func (c *Client) DirVersion(dir uint64) string {
	return c.epoch + ":" + strconv.FormatUint(c.dvers.get(dir), 10)
}
