package client2

import (
	"encoding/json"
	"fmt"
	"net/http"
	_ "net/http/pprof"
	"os"
	"os/signal"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// testMounted: tests only (the client behind a FUSE mount).
var testMounted func(*Client)

// Mount connects, mounts and serves until unmounted or SIGINT/SIGTERM.
func Mount(cfg Config) error {
	t0 := time.Now()
	c, err := New(cfg)
	if err != nil {
		return err
	}
	if err := c.Start(); err != nil {
		return err
	}
	c.prefetchRoot()
	cfg = c.cfg

	// a previous client killed -9 leaves a dead mount (ENOTCONN)
	var st syscall.Stat_t
	if err := syscall.Stat(cfg.Mountpoint, &st); err == syscall.ENOTCONN {
		c.logf("detaching stale mount at %s", cfg.Mountpoint)
		syscall.Unmount(cfg.Mountpoint, 2 /* MNT_DETACH */)
	}

	c.root = &node{c: c, ino: wire2.RootIno}
	c.knodes[wire2.RootIno] = c.root
	et, at, nt := cfg.EntryTimeout, cfg.AttrTimeout, cfg.NegTimeout
	mw, mb := 1<<20, 64
	if cfg.MaxWrite > 0 {
		mw = cfg.MaxWrite
	}
	if cfg.MaxBackground > 0 {
		mb = cfg.MaxBackground
	}
	if c.exp("spin") && cfg.SpinRead == 0 {
		cfg.SpinRead = 20 * time.Microsecond
	}
	mopts := []string{"default_permissions"}
	if c.exp("nodefperm") {
		mopts = nil
	}
	opts := &fs.Options{
		// Mode 000 is explicit. The bridge otherwise replaces it with 0644/0755.
		NullPermissions: true,
		EntryTimeout:    &et,
		AttrTimeout:     &at,
		NegativeTimeout: &nt,
		RootStableAttr:  &fs.StableAttr{Ino: wire2.RootIno},
		MountOptions: fuse.MountOptions{
			AllowOther:           true,
			Options:              mopts,
			FsName:               "sfs2:" + cfg.Vol,
			Name:                 "sfs2",
			MaxWrite:             mw,
			MaxBackground:        mb,
			DirectMount:          true,
			Debug:                cfg.FuseDebug,
			DisableXAttrs:        c.exp("noxattr"),
			EnableSymlinkCaching: c.exp("symlinks"),
			SpinRead:             cfg.SpinRead,
		},
	}
	if c.exp("killpriv") {
		opts.MountOptions.ExtraCapabilities |= capHandleKillprivV2
	}
	if c.exp("noopendir") {
		opts.NoOpendir = true
		opts.MountOptions.ExtraCapabilities |= capNoOpendirSupport
	}
	// O_APPEND write handles are direct I/O (fs.go appendOpenFlags); let a
	// shared mmap of one still work where the kernel allows it (6.6+)
	opts.MountOptions.ExtraCapabilities |= fuse.CAP_DIRECT_IO_ALLOW_MMAP
	if c.exp("writeback") {
		opts.MountOptions.ExtraCapabilities |= fuse.CAP_WRITEBACK_CACHE
	}
	if c.exp("gc400") && os.Getenv("GOGC") == "" {
		debug.SetGCPercent(400)
	}
	// nodeids = our inode numbers (never reused), so the raw lock wrapper
	// can name the inode of a FLUSH/RELEASE (locks.go)
	opts.ExternalNodeID = true
	opts.MountOptions.EnableLocks = true
	mount := func() (*fuse.Server, error) {
		var raw fuse.RawFileSystem = &lockRaw{RawFileSystem: fs.NewNodeFS(c.root, opts), c: c}
		if c.exp("killpriv") {
			raw = &killprivRaw{raw}
		}
		raw = &countingFS{raw}
		srv, err := fuse.NewServer(raw, cfg.Mountpoint, &opts.MountOptions)
		if err != nil {
			return nil, err
		}
		go srv.Serve()
		return srv, srv.WaitMount()
	}
	srv, err := mount()
	if err != nil {
		opts.DirectMount = false
		srv, err = mount()
	}
	if err != nil {
		c.Close()
		return fmt.Errorf("mount %s: %w", cfg.Mountpoint, err)
	}
	if err := mountReadahead(cfg.Mountpoint, mw>>10); err != nil {
		c.logf("mount readahead: %v (kernel default kept)", err)
	}
	ks := srv.KernelSettings()
	c.logf("fuse init: kernel %d.%d flags=%#x; max_write=%d max_background=%d exp=%v",
		ks.Major, ks.Minor, ks.Flags64(), mw, mb, c.ExpNames())
	c.server = srv
	if testMounted != nil {
		testMounted(c)
	}
	c.logf("ready vol=%s mnt=%s id=%s cto=%s in %v", cfg.Vol, cfg.Mountpoint, cfg.ID, cfg.CTO, time.Since(t0).Round(time.Microsecond))
	if cfg.Debug != "" {
		go c.serveDebug(cfg.Debug)
	}
	if cfg.Replay != "" {
		go c.replay(cfg.Replay)
	}
	sig := make(chan os.Signal, 2)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		s := <-sig
		c.logf("%v: unmounting", s)
		c.saveRecordingLog()
		c.publishAll()
		c.releaseAll("unmount", c.deadline())
		if err := srv.Unmount(); err != nil {
			c.logf("unmount: %v; detaching", err)
			syscall.Unmount(cfg.Mountpoint, 2)
		}
	}()
	srv.Wait()
	c.drain(sig)
	c.Close()
	return nil
}

// drain runs once the mount is gone, before the process exits: every write
// it acknowledged is committed to metad first (dirty files published, every
// lease flushed and released, which removes its journal). Until then it
// retries every second, for as long as metad stays unreachable, so a client
// retiring after another took its volume over (the host's handover) never
// exits with writes only in its journal: the next client of the volume
// runs on another cache directory and would not replay them. A further
// SIGINT or SIGTERM stops waiting; what is not committed then stays in the
// journal for the next start on this cache.
func (c *Client) drain(sig <-chan os.Signal) {
	t0 := time.Now()
	for try := 0; ; try++ {
		c.publishAll()
		c.releaseAll("unmount", c.deadline())
		files, leases := c.unflushed()
		if files == 0 && leases == 0 {
			if try > 0 {
				c.logf("drain: everything committed after %v", time.Since(t0).Round(time.Millisecond))
			}
			return
		}
		if try%30 == 0 {
			c.logf("drain: %d files and %d leases not committed yet; retrying (a signal stops waiting)", files, leases)
		}
		select {
		case s := <-sig:
			c.logf("drain: %v: exiting with %d files and %d leases not committed (kept in the journal)", s, files, leases)
			return
		case <-time.After(time.Second):
		}
	}
}

// unflushed counts the files holding unpublished data and the leases not
// yet released. A file whose ops were lost, or that was unlinked, has
// nothing left to publish.
func (c *Client) unflushed() (files, leases int) {
	c.mu.Lock()
	fds := make([]*fileData, 0, len(c.files))
	for _, fd := range c.files {
		fds = append(fds, fd)
	}
	c.mu.Unlock()
	for _, fd := range fds {
		fd.mu.Lock()
		if !fd.lost && !fd.gone && (fd.isDirty() || len(fd.appendBuf) > 0) {
			files++
		}
		fd.mu.Unlock()
	}
	return files, len(c.allLeases())
}

// rtMetrics: Go runtime CPU split and lock wait (cumulative since start).
func rtMetrics() map[string]float64 {
	names := []string{"/cpu/classes/total:cpu-seconds", "/cpu/classes/user:cpu-seconds",
		"/cpu/classes/gc/total:cpu-seconds", "/cpu/classes/idle:cpu-seconds", "/cpu/classes/scavenge/total:cpu-seconds",
		"/sync/mutex/wait/total:seconds", "/gc/cycles/total:gc-cycles", "/sched/goroutines:goroutines"}
	ss := make([]metrics.Sample, len(names))
	for i, n := range names {
		ss[i].Name = n
	}
	metrics.Read(ss)
	out := map[string]float64{}
	for _, s := range ss {
		switch s.Value.Kind() {
		case metrics.KindFloat64:
			out[s.Name] = s.Value.Float64()
		case metrics.KindUint64:
			out[s.Name] = float64(s.Value.Uint64())
		}
	}
	var ru syscall.Rusage
	syscall.Getrusage(syscall.RUSAGE_SELF, &ru)
	out["rusage_utime_s"] = float64(ru.Utime.Sec) + float64(ru.Utime.Usec)/1e6
	out["rusage_stime_s"] = float64(ru.Stime.Sec) + float64(ru.Stime.Usec)/1e6
	out["rusage_nvcsw"] = float64(ru.Nvcsw)
	out["rusage_nivcsw"] = float64(ru.Nivcsw)
	return out
}

func (c *Client) saveRecordingLog() {
	if c.rec == nil {
		return
	}
	if n, errno := c.SaveRecording(); errno != 0 {
		c.logf("record %s: save: errno %d", c.cfg.Record, errno)
	} else {
		c.logf("record %s: saved %d chunks", c.cfg.Record, n)
	}
}

func (c *Client) publishAll() {
	c.mu.Lock()
	var fds []*fileData
	for _, fd := range c.files {
		fds = append(fds, fd)
	}
	c.mu.Unlock()
	for _, fd := range fds {
		fd.publish()
	}
}

func (c *Client) Stats() map[string]any {
	r50, r99, rn := c.stats.rtt.pct()
	p50, p99, pn := c.stats.publishLat.pct()
	l50, l99, ln := c.stats.applyLag.pct()
	b50, b99, _ := c.stats.batchLat.pct()
	rc50, rc99, _ := c.stats.recallLat.pct()
	c.mu.Lock()
	ni, nd, nf := len(c.inodes), len(c.dirs), len(c.files)
	ev := map[string]int64{"inodes": c.bud.evictedInodes, "dirs": c.bud.evictedDirs, "lists": c.bud.evictedLists,
		"dirents": int64(c.bud.dirents), "list_ents": int64(c.bud.listEnts), "max_inodes": int64(c.bud.maxInodes),
		"max_dirents": int64(c.bud.maxDirents), "max_list_ents": int64(c.bud.maxListEnts),
		"inline_stripped": c.bud.strippedInline, "max_inline": c.bud.maxInline}
	c.mu.Unlock()
	rd := map[string]int64{}
	for i := range c.stats.rd {
		rd[rdNames[i]] = c.stats.rd[i].Load()
	}
	fw50, fw99, _ := c.stats.frameWait.pct()
	lateFilesNow, lateBytesNow := c.late.held()
	return map[string]any{
		"quota": c.quotaStats(),
		"reads": rd, "read_barriers": c.stats.readBarriers.Load(), "read_loads": c.stats.readLoads.Load(), "frame_wait_us_p50": fw50, "frame_wait_us_p99": fw99,
		"connected": c.k.connected(), "stamp": c.k.stamp.Load(),
		"req_rtt_us_p50": r50, "req_rtt_us_p99": r99, "reqs": rn,
		"publish_us_p50": p50, "publish_us_p99": p99, "publishes": pn, "create_data": c.stats.createData.Load(),
		"delta_puts": c.stats.deltaPuts.Load(), "need_batches": c.stats.needBatches.Load(), "wb_named": c.stats.wbNamed.Load(), "dlock_ops": c.stats.dlockOps.Load(), "dlock_files": c.stats.dlockFiles.Load(), "dlock_refused": c.stats.dlockRefused.Load(), "delta_refused": c.st.deltaRefused.Load(),
		"patches": c.stats.patches.Load(), "patch_stale": c.stats.patchStale.Load(), "merges": c.stats.merges.Load(), "fills": c.stats.fills.Load(), "leaves_reused": c.stats.leavesReused.Load(), "leaves_fetched": c.stats.leavesFetched.Load(),
		"append_rounds": c.stats.appendRounds.Load(), "append_fallback": c.stats.appendFallback.Load(), "shed_retries": c.stats.shedRetries.Load(),
		"apply_lag_us_p50": l50, "apply_lag_us_p99": l99, "events_remote": ln,
		"events": c.stats.events.Load(), "events_late_skipped": c.stats.eventsLate.Load(), "chunk_fetches": c.stats.chunkFetch.Load(),
		"bytes_fetched": c.st.bytesFetched.Load(), "bytes_sent": c.st.bytesSent.Load(),
		"overwrites": c.stats.overwrites.Load(), "reconnects": c.stats.reconnects.Load(), "store_refused": c.stats.storeRefused.Load(),
		"resyncs": c.stats.resyncs.Load(), "keep_cache_opens": c.stats.keepCache.Load(), "page_runs": c.stats.pageRuns.Load(), "c1_known": c.stats.c1Known.Load(), "c1_kept": c.stats.c1Kept.Load(),
		"open_getattrs":  c.stats.openGetattr.Load(),
		"replaced_attrs": c.stats.replacedAttr.Load(),
		"mtime_folded":   c.stats.mtimeFolded.Load(),
		"leases":         c.stats.leases.Load(), "releases": c.stats.releases.Load(), "recalls": c.stats.recalls.Load(), "trash_rotations": c.stats.trashRotations.Load(),
		"local_ops": c.stats.localOps.Load(), "batches": c.stats.batches.Load(), "batch_fails": c.stats.batchFails.Load(),
		"late_files": lateFilesNow, "late_bytes": lateBytesNow, "late_saved": c.stats.lateSaved.Load(), "late_given_up": c.stats.lateGivenUp.Load(),
		"lost_ops_reported": c.stats.lostOps.Load(), "cancelled_ops": c.stats.cancelled.Load(),
		"backpressure_waits": c.stats.backpressure.Load(), "batch_splits": c.stats.batchSplits.Load(), "shared_outside": c.stats.sharedOutside.Load(), "dropped_stale": c.stats.droppedStale.Load(),
		"cachedir_opens": c.stats.cacheDirOpens.Load(), "listcache_hits": c.stats.listCacheHits.Load(), "listcache_miss": c.stats.listCacheMiss.Load(), "catchups": c.stats.catchups.Load(), "catchup_fails": c.stats.catchupFails.Load(), "catchup_events": c.stats.catchupEvents.Load(), "forgets": c.stats.forgets.Load(), "kern_drops": c.stats.kernDrops.Load(), "catchup_bytes": c.stats.catchupBytes.Load(), "evict": ev, "cfr_clones": c.stats.cfrClones.Load(), "coalesced_ops": c.stats.coalesced.Load(), "batch_us_p50": b50, "batch_us_p99": b99,
		"recall_answer_us_p50": rc50, "recall_answer_us_p99": rc99,
		"cached_inodes": ni, "cached_dirs": nd, "cached_files": nf,
		"lease_fences": c.stats.leaseFences.Load(), "locks_lost": c.stats.locksLost.Load(), "fence_shared_ops": c.stats.fenceShared.Load(),
		"renew_slow": c.stats.renewSlow.Load(), "renew_late": c.stats.renewLate.Load(), "renew_fails": c.stats.renewFails.Load(), "renew_max_us": c.stats.renewMaxUs.Load(),
		"tree_deletes": c.stats.treeDeletes.Load(), "tree_dropped_ops": c.stats.treeDropped.Load(), "tree_retired": c.stats.treeRetired.Load(),
		"replayed_ops": c.stats.replayedOps.Load(), "reclaims": c.stats.reclaims.Load(), "lease_losses": c.stats.leaseLosses.Load(),
		"req_timeouts": c.stats.timeouts.Load(), "pings": c.stats.pings.Load(), "dead_conns": c.stats.deadConns.Load(),
	}
}

func (c *Client) serveDebug(addr string) {
	runtime.SetBlockProfileRate(10000) // 10 µs
	runtime.SetMutexProfileFraction(20)
	mux := http.DefaultServeMux // carries /debug/pprof/*
	mux.HandleFunc("/fuseops", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("reset") != "" {
			ResetOpStats()
		}
		json.NewEncoder(w).Encode(map[string]any{"ops": OpStats(), "rt": rtMetrics()})
	})
	mux.HandleFunc("/stats", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(c.Stats())
	})
	mux.HandleFunc("/readpath", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		m := c.fs.stats()
		for k, v := range c.replayStatsMap() {
			m[k] = v
		}
		m["chunk_fetches"] = c.stats.chunkFetch.Load()
		m["bytes_fetched"] = c.st.bytesFetched.Load()
		json.NewEncoder(w).Encode(m)
	})
	mux.HandleFunc("POST /record/save", func(w http.ResponseWriter, r *http.Request) {
		n, errno := c.SaveRecording()
		if errno != 0 {
			http.Error(w, errno.Error(), 500)
			return
		}
		fmt.Fprintf(w, "%d\n", n)
	})

	if err := http.ListenAndServe(addr, mux); err != nil {
		c.logf("debug http: %v", err)
	}
}

// Loopback mounts a plain go-fuse loopback of dir (FUSE floor measurement).
func Loopback(dir, mnt string) error {
	root, err := fs.NewLoopbackRoot(dir)
	if err != nil {
		return err
	}
	sec := time.Second
	srv, err := fs.Mount(mnt, root, &fs.Options{EntryTimeout: &sec, AttrTimeout: &sec, NegativeTimeout: &sec,
		MountOptions: fuse.MountOptions{AllowOther: true, MaxWrite: 1 << 20, DirectMount: true, FsName: "loop", Name: "loop"}})
	if err != nil {
		return err
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() { <-sig; srv.Unmount() }()
	srv.Wait()
	return nil
}
