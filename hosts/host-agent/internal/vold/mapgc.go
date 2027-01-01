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

// Map segments are cached under <DataDir>/maps/<sha> and images under
// <DataDir>/images/<sha>. Each commit writes its image and the segments it
// changed, and each open writes what it fetched, so a host that commits all
// day grew the directories by ~150k files a day. Both are caches for reads (a
// miss falls back to the object store), and the segments a commit wrote are
// also a second copy of them: 2026-12-03 object storage lost 16 segments it
// had acknowledged, and the last copies were these files, removed an hour
// after their commit.
//
// So the pass keeps a cached image for imageKeepAge after it was last written
// or opened (touchCached), longer while a mount or a queued job names it, and
// every segment a kept image names, mounted or not. imageKeepAge is the
// control plane's hold of the same segments (vol/meta.ts META_HOLD_MS): for
// that long a lost segment has two copies to come back from. A segment no
// kept image names goes once it is mapGCMinAge old.
const (
	mapGCInterval = 10 * time.Minute
	mapGCFirstRun = 3 * time.Minute
	// mapGCMinAge: a map no kept image names is still kept this long. An open
	// writes the segments it fetched before the image that names them.
	mapGCMinAge = time.Hour
	// mapGCMaxRemove bounds one pass's deletes (images and maps).
	mapGCMaxRemove = 20000
	// mapGCPassPause separates the passes of one drain.
	mapGCPassPause = 3 * time.Second
	// imageTouchAfter: an open refreshes a cached image's mtime only when it
	// is older than this, so a busy image costs one write an hour.
	imageTouchAfter = time.Hour
)

// imageKeepAge is how long a cached image nothing names outlives its last
// write or open, and its segments with it. A var for tests.
var imageKeepAge = 48 * time.Hour

// touchCached marks a cached image as used now, when it was last marked over
// imageTouchAfter ago.
func touchCached(p string, now time.Time) {
	if st, err := os.Stat(p); err == nil && now.Sub(st.ModTime()) > imageTouchAfter {
		_ = os.Chtimes(p, now, now)
	}
}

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
					log.Printf("[vold] map cache: removed %d unreferenced image and segment files", total)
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
// one not yet recovered), and what queued jobs name (jobImageShas). maps are
// segments a job names without an image. why is non-empty when a state or
// job file could not be read: the caller then keeps everything.
func (d *Daemon) liveImageShas() (live, maps map[string]bool, why string) {
	live, maps = map[string]bool{}, map[string]bool{}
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
	if why := d.jobImageShas(live, maps); why != "" {
		return nil, nil, why
	}
	root := filepath.Join(d.cfg.DataDir, "mounts")
	ids, err := os.ReadDir(root)
	if err != nil && !os.IsNotExist(err) {
		return nil, nil, fmt.Sprintf("cannot list %s: %v", root, err)
	}
	for _, id := range ids {
		gens, err := os.ReadDir(filepath.Join(root, id.Name()))
		if os.IsNotExist(err) {
			continue // retired since the listing
		}
		if err != nil {
			return nil, nil, fmt.Sprintf("cannot list mount %s: %v", id.Name(), err)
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
				return nil, nil, fmt.Sprintf("state file %s unreadable: %v", p, err)
			}
			add(&st)
		}
	}
	return live, maps, ""
}

// jobImageShas adds what queued jobs will read: an index build's commit and
// its parent (index-jobs), a chunk write behind the ack (behind), and a
// metadata flush not done yet (metapending), whose segments may be in no
// cached image. Old jobs are the ones that matter: a young image is kept
// anyway.
func (d *Daemon) jobImageShas(live, maps map[string]bool) string {
	read := func(dir string, each func([]byte) error) string {
		ents, err := os.ReadDir(filepath.Join(d.cfg.DataDir, dir))
		if os.IsNotExist(err) {
			return ""
		}
		if err != nil {
			return fmt.Sprintf("cannot list %s: %v", dir, err)
		}
		for _, e := range ents {
			if !strings.HasSuffix(e.Name(), ".json") {
				continue
			}
			p := filepath.Join(d.cfg.DataDir, dir, e.Name())
			b, err := os.ReadFile(p)
			if os.IsNotExist(err) {
				continue // done since the listing
			}
			if err == nil {
				err = each(b)
			}
			if err != nil {
				return fmt.Sprintf("job file %s unreadable: %v", p, err)
			}
		}
		return ""
	}
	add := func(rs ...CommitRef) {
		for _, r := range rs {
			if r.ImageSha != "" {
				live[r.ImageSha] = true
			}
		}
	}
	if why := read("index-jobs", func(b []byte) error {
		var j indexJob
		err := json.Unmarshal(b, &j)
		add(j.Ref, j.Parent)
		return err
	}); why != "" {
		return why
	}
	if why := read("behind", func(b []byte) error {
		var j behindJob
		err := json.Unmarshal(b, &j)
		add(j.Ref)
		return err
	}); why != "" {
		return why
	}
	return read("metapending", func(b []byte) error {
		var p metaPending
		err := json.Unmarshal(b, &p)
		for _, o := range p.Meta {
			switch o.Kind {
			case MetaMaps:
				maps[o.Sha] = true
			case MetaImage:
				live[o.Sha] = true
			}
		}
		return err
	})
}

// gcMaps removes up to limit files nothing needs and returns how many it
// removed: first the cached images past imageKeepAge that nothing names, then
// the map segments no kept image or job names, once they are minAge old.
// Everything is kept when anything is unclear: no object store to refetch
// from, an unreadable state or job file, a kept image that does not parse.
func (d *Daemon) gcMaps(now time.Time, minAge time.Duration, limit int) int {
	if d.cfg.Objects == nil {
		d.mapGCKept("no object store to refetch a removed segment from")
		return 0
	}
	live, keep, why := d.liveImageShas()
	if why != "" {
		d.mapGCKept("%s", why)
		return 0
	}
	imgDir := filepath.Join(d.cfg.DataDir, "images")
	ents, err := os.ReadDir(imgDir)
	if err != nil {
		d.mapGCKept("cannot list %s: %v", imgDir, err)
		return 0
	}
	// Images are content-addressed and never change: a parse is kept for as
	// long as its file is.
	parsed := map[string][]string{}
	mark := func(name string) bool {
		segs, ok := d.mapGCSegs[name]
		if !ok {
			raw, err := os.ReadFile(filepath.Join(imgDir, name))
			if err != nil {
				if !os.IsNotExist(err) {
					d.mapGCKept("image %s unreadable: %v", name, err)
				}
				return os.IsNotExist(err)
			}
			desc, err := ParseImageDesc(raw)
			if err != nil {
				d.mapGCKept("image %s does not parse: %v", name, err)
				return false
			}
			for _, s := range desc.Segments {
				if s != nil {
					segs = append(segs, *s)
				}
			}
		}
		parsed[name] = segs
		for _, s := range segs {
			keep[s] = true
		}
		return true
	}
	var stale []string
	for _, e := range ents {
		name := e.Name()
		if validSha(name) != nil {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue // removed since the listing
		}
		if !live[name] && now.Sub(info.ModTime()) >= imageKeepAge {
			stale = append(stale, name)
			continue
		}
		if !mark(name) {
			return 0
		}
	}
	// An open that read a stale image since the listing refreshed its mtime
	// (touchCached): it is kept, segments and all.
	var gone []string
	for _, name := range stale {
		if st, err := os.Stat(filepath.Join(imgDir, name)); err == nil && now.Sub(st.ModTime()) < imageKeepAge {
			if !mark(name) {
				return 0
			}
			continue
		}
		gone = append(gone, name)
	}
	// A live image not in the cache names nothing here; one that is was marked above.
	d.mapGCSegs = parsed

	removed := 0
	for _, name := range gone {
		if removed >= limit || d.ctx.Err() != nil {
			return removed
		}
		if os.Remove(filepath.Join(imgDir, name)) == nil {
			removed++
		}
	}

	mapDir := filepath.Join(d.cfg.DataDir, "maps")
	f, err := os.Open(mapDir)
	if err != nil {
		d.mapGCKept("cannot open %s: %v", mapDir, err)
		return removed
	}
	defer f.Close()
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
