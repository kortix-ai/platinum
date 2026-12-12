package metad

// Scheduled history GC (metad -gc-keep, -gc-every).
//
// Every GCEvery one metad of the store (whichever claims the pass row
// first: gcClaim) walks every volume and, with cutoff = StampAtAge(GCKeep):
//
//   - GC + TrimLog: deletes history and log rows that no read at a point
//     at or after the cutoff can reach. GC keeps what every snapshot and
//     every fork child's stamp reads (its pins), and TrimLog keeps a fork
//     child's log, so a retained snapshot or fork never loses a row. A
//     volume with no write since its last collection is skipped.
//   - TrimOps: deletes idempotency records older than the cutoff (and
//     OpRetain), except those of clients that hold a lease.
//   - TrimLocks: deletes the expired lock entries, rows and lock leases of
//     clients that are gone (locks.go).
//
// A volume whose history the retention pass collects (it has clock marks,
// ("clk", ns), written by Retain on every pass) gets TrimOps only: Retain
// keeps history back to its own horizon (vol.retention_days), and GCKeep
// must not cut it shorter.

import (
	"bytes"
	"encoding/binary"
	"errors"
	"log"
	"sync/atomic"
	"time"
)

type gcSchedStats struct {
	passes, volumes, skippedIdle, skippedRetain, errs  atomic.Int64
	deleted, collapsed, logTrimmed, opsTrimmed, lastNs atomic.Int64
	sweeps, sweepDeleted, sweepGarbage, sweepHeld      atomic.Int64 // chunk-row sweep (blobgc.go)
}

func (g *gcSchedStats) out() map[string]int64 {
	return map[string]int64{"passes": g.passes.Load(), "volumes": g.volumes.Load(), "skipped_idle": g.skippedIdle.Load(),
		"skipped_retain": g.skippedRetain.Load(), "errors": g.errs.Load(), "deleted": g.deleted.Load(), "collapsed": g.collapsed.Load(),
		"log_trimmed": g.logTrimmed.Load(), "ops_trimmed": g.opsTrimmed.Load(), "last_pass_ns": g.lastNs.Load(),
		"sweeps": g.sweeps.Load(), "sweep_deleted": g.sweepDeleted.Load(), "sweep_garbage": g.sweepGarbage.Load(), "sweep_held": g.sweepHeld.Load()}
}

// gcPassKey: the unix ns of the last pass's start, store-wide.
func gcPassKey(prefix string) []byte { return pack(prefix + "-gcpass") }

// gcClaim takes the pass if none started within every (one metad wins:
// the read and the write are one transaction).
func gcClaim(kv KV, prefix string, every time.Duration, now time.Time) (bool, error) {
	r, _, _, err := kv.Update(func(tx Tx) (any, error) {
		if b := must(tx.Get(gcPassKey(prefix))); len(b) == 8 && now.UnixNano()-int64(binary.BigEndian.Uint64(b)) < int64(every) {
			return false, nil
		}
		tx.Set(gcPassKey(prefix), binary.BigEndian.AppendUint64(nil, uint64(now.UnixNano())))
		return true, nil
	})
	if err != nil {
		return false, err
	}
	return r.(bool), nil
}

func (s *Server) gcLoop() {
	keep, every := s.cfg.GCKeep, s.cfg.GCEvery
	if keep <= 0 {
		return
	}
	if every <= 0 {
		every = time.Hour
	}
	t := time.NewTicker(min(every, time.Minute))
	defer t.Stop()
	for {
		select {
		case <-s.quit:
			return
		case <-t.C:
		}
		ok, err := gcClaim(s.kv, s.cfg.Prefix, every, time.Now())
		if err != nil {
			log.Printf("metad gc: claim: %v", err)
			continue
		}
		if ok {
			s.gcPass(keep)
		}
	}
}

// gcPass is one scheduled pass over every volume.
func (s *Server) gcPass(keep time.Duration) {
	g := &s.gcStats
	t0 := time.Now()
	cut, err := StampAtAge(s.kv, keep)
	if err != nil {
		log.Printf("metad gc: cutoff: %v", err)
		g.errs.Add(1)
		return
	}
	vols, err := gcVolumes(s.kv, s.cfg.Prefix)
	if err != nil {
		log.Printf("metad gc: list volumes: %v", err)
		g.errs.Add(1)
		return
	}
	// name-keyed (pre short id) volumes are not in the registry: add the
	// ones this metad has open
	s.mu.Lock()
	for n := range s.vols {
		vols = append(vols, n)
	}
	s.mu.Unlock()
	seen := map[string]bool{}
	var del, coll, logs, ops int64
	for _, vol := range vols {
		if seen[vol] {
			continue
		}
		seen[vol] = true
		d, c, l, o, err := GCVolume(s.kv, s.cfg.Prefix, vol, cut, g)
		if errors.Is(err, errNoVolume) {
			continue
		}
		if err != nil {
			log.Printf("metad gc: %s: %v", vol, err)
			g.errs.Add(1)
			continue
		}
		g.volumes.Add(1)
		del, coll, logs, ops = del+d, coll+c, logs+l, ops+o
	}
	g.passes.Add(1)
	g.lastNs.Store(t0.UnixNano())
	g.deleted.Add(del)
	g.collapsed.Add(coll)
	g.logTrimmed.Add(logs)
	g.opsTrimmed.Add(ops)
	log.Printf("metad gc: pass keep=%v cutoff=%x volumes=%d deleted=%d collapsed=%d log=%d ops=%d in %v",
		keep, cut, len(seen), del, coll, logs, ops, time.Since(t0).Round(time.Millisecond))
	if s.claims {
		s.sweepPass(keep)
	}
}

// sweepPass runs the chunk-row sweep (blobgc.go) after the history GC, its
// deletes held until claims have been on for keep.
func (s *Server) sweepPass(keep time.Duration) {
	g := &s.gcStats
	t0 := time.Now()
	st, err := SweepChunkRows(s.kv, s.cfg.Prefix, SweepOpts{Grace: keep})
	if err != nil {
		log.Printf("metad gc: chunk-row sweep: %v", err)
		g.errs.Add(1)
		return
	}
	g.sweeps.Add(1)
	g.sweepDeleted.Add(st.Deleted)
	g.sweepGarbage.Store(st.Garbage)
	if st.Held != "" {
		g.sweepHeld.Add(1)
	}
	log.Printf("metad gc: chunk-row sweep: volumes=%d inodes=%d blocks=%d candidates=%d garbage=%d deleted=%d claimed=%d claims_trimmed=%d shards=%d held=%q in %v",
		st.Volumes, st.Inodes, st.ListBlocks, st.Candidates, st.Garbage, st.Deleted, st.Claimed, st.ClaimsTrimmed, st.Shards, st.Held,
		time.Since(t0).Round(time.Millisecond))
}

// GCVolume collects one volume up to cutoff as the scheduled pass does
// (see the top of this file). g (may be nil) counts the skips.
func GCVolume(kv KV, prefix, vol string, cutoff []byte, g *gcSchedStats) (deleted, collapsed, logRows, opRows int64, err error) {
	k, err := volKeys(kv, prefix, vol, false)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	type state struct {
		retained, idle bool
	}
	r, err := kv.Read(func(tx Tx) (any, error) {
		var st state
		// ("clk", ns): the retention pass's clock marks (retain.go)
		b, e := prefixRange(cat(k.p, pack("clk")))
		st.retained = len(mustRange(tx.GetRange(b, e, 1))) > 0
		floor := must(tx.Get(k.gcFloorKey()))
		newest := newestLogStamp(tx, k)
		st.idle = floor != nil && (newest == nil || bytes.Compare(newest, floor) <= 0)
		return st, nil
	})
	if err != nil {
		return 0, 0, 0, 0, err
	}
	st := r.(state)
	switch {
	case st.retained:
		if g != nil {
			g.skippedRetain.Add(1)
		}
	case st.idle:
		// nothing was written since the last collection, so nothing more
		// was superseded
		if g != nil {
			g.skippedIdle.Add(1)
		}
	default:
		gs, err := GC(kv, prefix, vol, cutoff, false)
		if err != nil {
			return 0, 0, 0, 0, err
		}
		deleted, collapsed = gs.Deleted, gs.Collapsed
		if logRows, err = TrimLog(kv, prefix, vol, cutoff); err != nil {
			return deleted, collapsed, 0, 0, err
		}
	}
	opRows, err = TrimOps(kv, prefix, vol, cutoff)
	if err == nil {
		_, err = TrimLocks(kv, prefix, vol, time.Now().UnixNano())
	}
	return deleted, collapsed, logRows, opRows, err
}

// newestLogStamp: the stamp of the volume's newest log entry (nil: none).
func newestLogStamp(tx Tx, k *keys) []byte {
	var fs [logBuckets]RangeFuture
	var pre [logBuckets][]byte
	for b := 0; b < logBuckets; b++ {
		pre[b] = k.logPrefix(b)
		lo, hi := prefixRange(pre[b])
		fs[b] = tx.GetRangeRev(lo, hi, 1)
	}
	var best []byte
	for b := 0; b < logBuckets; b++ {
		for _, kv := range mustRange(fs[b]) {
			if len(kv.Key) >= len(pre[b])+stampLen {
				if st := kv.Key[len(pre[b]) : len(pre[b])+stampLen]; bytes.Compare(st, best) > 0 {
					best = append([]byte(nil), st...)
				}
			}
		}
	}
	return best
}

// gcVolumes: the volumes in the short-id registry (volid.go).
func gcVolumes(kv KV, prefix string) ([]string, error) {
	var out []string
	reg := vidCounterKey(prefix)
	b, e := prefixRange(reg)
	for {
		var last []byte
		n := 0
		if _, err := kv.Read(func(tx Tx) (any, error) {
			kvs := mustRange(tx.GetRange(b, e, 2000))
			n = len(kvs)
			for _, p := range kvs {
				last = p.Key
				if s, _, err := decodeStr(p.Key[len(reg):]); err == nil {
					out = append(out, s)
				}
			}
			return nil, nil
		}); err != nil {
			return out, err
		}
		if n < 2000 {
			return out, nil
		}
		b = cat(last, []byte{0x00})
	}
}
