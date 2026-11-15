package vold

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Map segments are cached under <DataDir>/maps/<sha>. Each commit writes the
// segments it changed and nothing removed them, so a host that commits all day
// grew the directory by ~150k files/day. The cache is only a cache: a segment
// is read back solely by a map's segment load, which falls back to the object store on a
// miss. The pass below therefore removes a segment only when no image this
// host may still open names it, and only once it is old enough that no commit
// or open that is writing it can still be racing the pass.
const (
	mapGCInterval = 10 * time.Minute
	mapGCFirstRun = 3 * time.Minute
	// mapGCMinAge: a map or image younger than this is never touched. A commit
	// writes its image, then its maps; an open writes the maps it fetched.
	mapGCMinAge = time.Hour
	// mapGCMaxRemove bounds one pass's deletes.
	mapGCMaxRemove = 20000
	// mapGCPassPause separates the passes of one drain.
	mapGCPassPause = 3 * time.Second
)

// mapGCKept says why a pass kept every map. Silent, a pass that never runs
// (a torn state file, a stuck image) would leave the directory growing unseen.
func (d *Daemon) mapGCKept(format string, args ...any) {
	log.Printf("[vold] map cache: pass skipped, keeping every segment: "+format, args...)
}

// mapGCLoop runs gcMaps until the daemon stops.
func (d *Daemon) mapGCLoop() {
	t := time.NewTimer(mapGCFirstRun)
	defer t.Stop()
	for {
		select {
		case <-d.ctx.Done():
			return
		case <-t.C:
		}
		// A backlog (a host that never ran this) drains in passes a few
		// seconds apart, so the unlinks never run as one burst.
		for total := 0; d.ctx.Err() == nil; {
			n := d.gcMaps(time.Now(), mapGCMinAge, mapGCMaxRemove)
			if total += n; n < mapGCMaxRemove {
				if total > 0 {
					log.Printf("[vold] map cache: removed %d unreferenced segment files", total)
				}
				break
			}
			select {
			case <-d.ctx.Done():
			case <-time.After(mapGCPassPause):
			}
		}
		t.Reset(mapGCInterval)
	}
}

// liveImageShas lists the image shas this host may still open: every mount's
// base and mounted commit and a view's unfinished catch-ups, from the open
// mounts and from every state.json on disk (a closed mount still flushing, or
// one not yet recovered). why is non-empty when a state file could not be
// read: the caller then keeps everything.
func (d *Daemon) liveImageShas() (live map[string]bool, why string) {
	live = map[string]bool{}
	add := func(st *mountState) {
		for _, r := range append([]CommitRef{st.BaseRef, st.MountedCommit}, st.Toward...) {
			if r.ImageSha != "" {
				live[r.ImageSha] = true
			}
		}
	}
	for _, m := range d.All() {
		m.stMu.Lock()
		add(&m.st)
		m.stMu.Unlock()
	}
	root := filepath.Join(d.cfg.DataDir, "mounts")
	ids, err := os.ReadDir(root)
	if err != nil && !os.IsNotExist(err) {
		return nil, fmt.Sprintf("cannot list %s: %v", root, err)
	}
	for _, id := range ids {
		gens, err := os.ReadDir(filepath.Join(root, id.Name()))
		if os.IsNotExist(err) {
			continue // retired since the listing
		}
		if err != nil {
			return nil, fmt.Sprintf("cannot list mount %s: %v", id.Name(), err)
		}
		for _, g := range gens {
			p := filepath.Join(root, id.Name(), g.Name(), "state.json")
			b, err := os.ReadFile(p)
			if os.IsNotExist(err) {
				continue
			}
			var st mountState
			if err == nil {
				err = json.Unmarshal(b, &st)
			}
			if err != nil {
				return nil, fmt.Sprintf("state file %s unreadable: %v", p, err)
			}
			add(&st)
		}
	}
	return live, ""
}

// gcMaps removes up to limit map files nothing needs and returns how many it
// removed. A file is kept when it is younger than minAge, when an image this
// host may open names it, when any image younger than minAge names it (a
// commit in flight reuses old segments of its base), or when anything is
// unclear: no object store to refetch from, an unreadable state file, an
// image that does not parse.
func (d *Daemon) gcMaps(now time.Time, minAge time.Duration, limit int) int {
	if d.cfg.Objects == nil {
		d.mapGCKept("no object store to refetch a removed segment from")
		return 0
	}
	live, why := d.liveImageShas()
	if why != "" {
		d.mapGCKept("%s", why)
		return 0
	}
	imgDir := filepath.Join(d.cfg.DataDir, "images")
	keep := map[string]bool{}
	// Every segment a map in memory reads through, whatever image files
	// this host has: a mount reads its map lazily, from these files first.
	for _, m := range d.All() {
		add := func(sha string) { keep[sha] = true }
		if ls := m.ls.Load(); ls != nil && ls.base != nil {
			ls.base.segmentShas(add)
		}
		if nm := m.commitMap.Load(); nm != nil {
			nm.segmentShas(add)
		}
	}
	mark := func(path string) bool {
		raw, err := os.ReadFile(path)
		if err != nil {
			if !os.IsNotExist(err) {
				d.mapGCKept("image %s unreadable: %v", path, err)
			}
			return os.IsNotExist(err)
		}
		desc, err := ParseImageDesc(raw)
		if err != nil {
			d.mapGCKept("image %s does not parse: %v", path, err)
			return false
		}
		for _, s := range desc.Segments {
			if s != nil {
				keep[*s] = true
			}
		}
		return true
	}
	for sha := range live {
		if validSha(sha) == nil && !mark(filepath.Join(imgDir, sha)) {
			return 0
		}
	}
	ents, err := os.ReadDir(imgDir)
	if err != nil {
		d.mapGCKept("cannot list %s: %v", imgDir, err)
		return 0
	}
	for _, e := range ents {
		info, err := e.Info()
		if err != nil || validSha(e.Name()) != nil || now.Sub(info.ModTime()) >= minAge {
			continue
		}
		if !mark(filepath.Join(imgDir, e.Name())) {
			return 0
		}
	}

	mapDir := filepath.Join(d.cfg.DataDir, "maps")
	f, err := os.Open(mapDir)
	if err != nil {
		d.mapGCKept("cannot open %s: %v", mapDir, err)
		return 0
	}
	defer f.Close()
	removed := 0
	for removed < limit && d.ctx.Err() == nil {
		batch, err := f.ReadDir(1024)
		for _, e := range batch {
			name := e.Name()
			isMap := validSha(name) == nil
			// A leftover temp file of writeFile (<sha>.<ns>.tmp) is no map.
			if isMap && keep[name] || !isMap && !strings.HasSuffix(name, ".tmp") {
				continue
			}
			info, ierr := e.Info()
			if ierr != nil || !info.Mode().IsRegular() || now.Sub(info.ModTime()) < minAge {
				continue
			}
			if os.Remove(filepath.Join(mapDir, name)) == nil {
				removed++
			}
			if removed >= limit {
				break
			}
		}
		if err != nil {
			break
		}
	}
	return removed
}
