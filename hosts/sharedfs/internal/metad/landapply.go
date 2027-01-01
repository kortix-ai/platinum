package metad

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"sort"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Land apply: staged writes, then one visibility flip.
//
// A child change either writes a row a reader of the parent can reach today
// (a dentry; an inode, parent pointer or xattr row of an inode the parent
// has) or a row no reader can reach until a dentry names it (the inode, its
// chunk rows, parent pointer and xattrs of an inode the child created).
//
//  1. Staging: the unreachable rows, grouped per inode, in transactions of
//     <= landStageChanges changes run landPar at a time. They write no log
//     events. If any fails, the land stops: the parent is unchanged as
//     observed (the staged rows are unreachable; a re-run rewrites them).
//  2. Flip: every reachable change, the stats and inode counter, and every
//     event, in ONE transaction when it fits landFlipBytes: a reader sees
//     the parent before the land or after it, never between (Atomic). A
//     larger flip is split into sequential transactions (inodes, parent
//     pointers, xattrs, dentries) and is visible part by part, as every
//     land was before (Atomic=false).
//
// Fencing: the land holds the root lease of the parent and of the child
// (grant refuses while any other client holds a lease in either volume).
// Every shared-mode mutation reads the root lease row with a conflict range
// (walkFence), so it waits for the land; one in flight when the grant
// committed aborts and retries into the fence. Every land transaction reads
// the lease identity rows with a conflict range and checks holder and
// generation, so if the lease was lost (expired and broken by a writer) the
// transaction aborts instead of overwriting the writer. Renewal moves only
// the expiry row ("lexp", read as a snapshot here), from its own goroutine,
// so it never aborts a land transaction. Reads of the rows a change replaces
// are batched range reads (MultiGet / MultiHist) that keep the per-key
// conflict set, so history GC racing a land still aborts one of the two.

const (
	landStageChanges = 4000    // changes per staging transaction
	landStageBytes   = 2 << 20 // estimated mutation bytes per staging transaction
	landFlipBytes    = 6 << 20 // the single flip transaction's budget (FDB limit 10 MB)
	landFlipChanges  = 60000
	landSplitChanges = 4000 // per transaction when the flip is split
	landPar          = 8
)

// landEst: estimated mutation bytes of one change (live row + history row +
// its event, chunk rows of a copied version).
func landEst(ch landChange) int {
	n := 2*(48+len(ch.theirs)) + 64
	switch ch.key.kind {
	case 'd':
		n += 2*len(ch.key.name) + 160
	case 'i':
		n += 160 + len(ch.theirs)
		if t, _ := decInode(ch.theirs); t != nil && t.NChunks > 0 && !c1Only(t) && t.LR == "" {
			n += int(t.NChunks) * 96
		}
	}
	return n
}

type landApplier struct {
	v, cv   *Volume
	cid, ep string
	gens    [2]uint64
	theirs  map[uint64][]byte // inode rows this land writes (create events read them here)
	res     *wire2.LandResult
}

// landTxn: one apply transaction's prefetched reads.
type landTxn struct {
	a      *landApplier
	chunks map[[2]uint64]RangeFuture // (ino, ver) → the child's chunk rows
}

func (lt *landTxn) inode(c *txc, ino uint64) *wire2.Inode {
	if lt != nil {
		if b, ok := lt.a.theirs[ino]; ok {
			in, _ := decInode(b)
			return in
		}
	}
	return c.inode(ino)
}

func (lt *landTxn) chunkRows(c *txc, cp []byte, ino, ver uint64) []KVPair {
	if lt != nil {
		if f := lt.chunks[[2]uint64{ino, ver}]; f != nil {
			return mustRange(f)
		}
	}
	b, e := prefixRange(cp)
	return mustRange(c.tx.GetRange(b, e, 0))
}

// apply runs the land's writes (apply is ordered inodes, parent pointers,
// xattrs, dentries) and fills res.
func (a *landApplier) apply(apply []landChange) error {
	v := a.v
	a.theirs = map[uint64][]byte{}
	for _, ch := range apply {
		if ch.key.kind == 'i' && !isTomb(ch.theirs) {
			a.theirs[ch.key.ino] = ch.theirs
		}
	}
	// a land that died between its staging and its flip left rows nobody
	// can reach: remove them before reading which inodes exist (we hold the
	// parent's root lease, so every other land record is dead)
	if _, err := sweepLands(v.srv.kv, v.k, a.cv.name); err != nil {
		return fmt.Errorf("sweep dead lands: %w (nothing applied)", err)
	}
	exists, err := a.existing(apply)
	if err != nil {
		return fmt.Errorf("read parent inodes: %w (nothing applied)", err)
	}
	units := map[uint64][]landChange{}
	var unitInos []uint64
	var flip []landChange
	flipBytes := 0
	for _, ch := range apply {
		if ch.key.kind != 'd' && !exists[ch.key.ino] {
			if units[ch.key.ino] == nil {
				unitInos = append(unitInos, ch.key.ino)
			}
			units[ch.key.ino] = append(units[ch.key.ino], ch)
			continue
		}
		flip = append(flip, ch)
		flipBytes += landEst(ch)
	}
	sort.Slice(unitInos, func(i, j int) bool { return unitInos[i] < unitInos[j] })
	var stages [][]landChange
	var cur []landChange
	curB := 0
	for _, ino := range unitInos {
		u := units[ino]
		ub := 0
		for _, ch := range u {
			ub += landEst(ch)
		}
		if len(cur) > 0 && (len(cur)+len(u) > landStageChanges || curB+ub > landStageBytes) {
			stages = append(stages, cur)
			cur, curB = nil, 0
		}
		cur = append(cur, u...)
		curB += ub
	}
	if len(cur) > 0 {
		stages = append(stages, cur)
	}

	stop := a.renewLoop()
	defer stop()

	// 1. staging, landPar transactions at a time, after the land record
	// (landHdr) that lets a sweep find them if this land dies before its flip
	if len(stages) > 0 {
		cname := a.cv.name
		if _, err := a.txn("begin", nil, false, false, func(c *txc) {
			b, _ := json.Marshal(landHdr{Gens: a.gens, At: c.now})
			c.tx.Set(c.k.lland(cname), b)
			// the parent allocates above every inode this land stages, and a
			// fork of the parent from now on starts above them: nothing can
			// reuse a staged inode number while it is unreachable
			// (atomic max: no read conflict on the family counter)
			if ci := leInt(must(c.tx.Get(a.cv.k.ialloc()))); ci > 0 {
				c.tx.Max(c.k.ialloc(), ci)
			}
		}); err != nil {
			return fmt.Errorf("begin: %w (nothing applied)", err)
		}
		a.res.Txns++
		var wg sync.WaitGroup
		var mu sync.Mutex
		var firstErr error
		sem := make(chan struct{}, landPar)
		for i, part := range stages {
			mu.Lock()
			failed := firstErr != nil
			mu.Unlock()
			if failed {
				break
			}
			sem <- struct{}{}
			wg.Add(1)
			go func(i int, part []landChange) {
				defer func() { <-sem; wg.Done() }()
				_, err := a.txn(fmt.Sprintf("stage %d", i), part, false, false, func(c *txc) {
					for _, ch := range part {
						c.tx.Set(c.k.lstage(a.cv.name, ch.key.ino), []byte{1})
					}
				})
				mu.Lock()
				defer mu.Unlock()
				if err != nil && firstErr == nil {
					firstErr = err
				}
				if err == nil {
					a.res.Txns++
					a.res.Applied += len(part)
				}
			}(i, part)
		}
		wg.Wait()
		if firstErr != nil {
			return fmt.Errorf("staging: %w (nothing visible changed; re-run)", firstErr)
		}
		if h := testLandAfterStage; h != nil {
			if err := h(); err != nil {
				return err
			}
		}
	}

	// 2. the flip
	parts := [][]landChange{flip}
	a.res.Atomic = true
	if flipBytes > landFlipBytes || len(flip) > landFlipChanges {
		a.res.Atomic = false
		parts = nil
		for off := 0; off < len(flip); off += landSplitChanges {
			parts = append(parts, flip[off:min(off+landSplitChanges, len(flip))])
		}
	}
	for i, part := range parts {
		last := i == len(parts)-1
		first := i == 0
		stamp, err := a.txn(fmt.Sprintf("flip %d/%d", i+1, len(parts)), part, true, last, func(c *txc) {
			switch {
			case last:
				// the staged rows are reachable now: the record goes
				b, e := prefixRange(c.k.lstagePre(a.cv.name))
				c.tx.ClearRange(b, e)
				c.tx.Clear(c.k.lland(a.cv.name))
			case first:
				// part of a split flip is visible from here: a sweep must
				// not remove the staged rows (a re-run completes the land)
				b, _ := json.Marshal(landHdr{Gens: a.gens, At: c.now, Flipped: true})
				c.tx.Set(c.k.lland(a.cv.name), b)
			}
		})
		if err != nil {
			if i == 0 {
				return fmt.Errorf("flip: %w (nothing visible changed; re-run)", err)
			}
			return fmt.Errorf("flip txn %d: %w (land partially applied; re-run to complete)", i+1, err)
		}
		a.res.Txns++
		a.res.Applied += len(part)
		a.res.Stamp = stampHex(stamp)
		if t := v.tail.Load(); t != nil {
			t.kickNow()
		}
	}
	return nil
}

// existing: which inodes of the change set the parent has now (snapshot
// range reads over inode-number runs; the parent is fenced). A parent that
// is itself a fork reads through layers, so every inode counts as existing
// (all changes go to the flip).
func (a *landApplier) existing(apply []landChange) (map[uint64]bool, error) {
	v := a.v
	out := map[uint64]bool{}
	var inos []uint64
	seen := map[uint64]bool{}
	for _, ch := range apply {
		if ch.key.kind != 'd' && !seen[ch.key.ino] {
			seen[ch.key.ino] = true
			inos = append(inos, ch.key.ino)
		}
	}
	if len(v.chain) > 1 {
		for _, ino := range inos {
			out[ino] = true
		}
		return out, nil
	}
	sort.Slice(inos, func(i, j int) bool { return inos[i] < inos[j] })
	// runs of nearby inode numbers: one snapshot range read each (rows the
	// child created are absent, so a run usually returns nothing)
	var runs [][]uint64
	start := 0
	for i := 1; i <= len(inos); i++ {
		if i == len(inos) || i-start >= 4096 || inos[i]-inos[i-1] > multiMaxGap {
			runs = append(runs, inos[start:i])
			start = i
		}
	}
	for off := 0; off < len(runs); off += 64 {
		part := runs[off:min(off+64, len(runs))]
		_, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			fs := make([]RangeFuture, len(part))
			for i, r := range part {
				fs[i] = tx.SnapGetRange(v.k.inode(r[0]), cat(v.k.inode(r[len(r)-1]), []byte{0x00}), 0)
			}
			pre := cat(v.k.p, pack("i"))
			for _, f := range fs {
				for _, kv := range mustRange(f) {
					if ino, _, err := decodeInt(kv.Key[len(pre):]); err == nil && seen[ino] && !isTomb(kv.Value) {
						out[ino] = true
					}
				}
			}
			return nil, nil
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// renewLoop keeps the land leases' expiry rows ahead while the land runs.
func (a *landApplier) renewLoop() func() {
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		tk := time.NewTicker(a.v.ttl() / 4)
		defer tk.Stop()
		for {
			select {
			case <-done:
				return
			case <-tk.C:
				a.v.srv.kv.UpdateHi(func(tx Tx) (any, error) {
					now := time.Now().UnixNano()
					for i, vol := range []*Volume{a.v, a.cv} {
						// never revive an expired lease: a sweep may already
						// have judged this land dead and removed its rows
						if l, _ := leaseGet(tx, vol.k, wire2.RootIno, false).get(); l != nil && l.Cid == landHolder && l.Gen == a.gens[i] && l.Exp > now {
							tx.Set(vol.k.lexp(wire2.RootIno), leBytes(now+int64(a.v.ttl())))
						}
					}
					return nil, nil
				})
			}
		}
	}()
	return func() { close(done); wg.Wait() }
}

// txn runs one apply transaction. events: write the changes' log events
// (the flip); finish: stats and inode counter (the last flip transaction).
func (a *landApplier) txn(name string, part []landChange, events, finish bool, extra func(*txc)) ([]byte, error) {
	v, cv := a.v, a.cv
	var pr landTxProf
	tU := time.Now()
	_, stamp, att, err := v.srv.kv.Update(func(rtx Tx) (any, error) {
		tB := time.Now()
		var ptx *profTx
		tx := rtx
		if landProf {
			ptx = &profTx{Tx: rtx}
			tx = ptx
		}
		ct := newCacheTx(tx)
		c := &txc{v: v, k: v.k, tx: ct, req: &wire2.Req{}, cid: a.cid, ep: a.ep, now: time.Now().UnixNano(), batch: true}
		cc := &txc{v: cv, k: cv.k, tx: ct, req: &wire2.Req{}, now: c.now}
		if err := c.roCheck(); err != nil {
			return nil, err
		}
		var lfs [2]leaseFut
		for i, vol := range []*Volume{v, cv} {
			lfs[i] = leaseGet(ct, vol.k, wire2.RootIno, true)
		}
		c.deferUncollapse()
		lt := &landTxn{a: a, chunks: map[[2]uint64]RangeFuture{}}
		lt.prefetch(c, cc, ct, part)
		for i, vol := range []*Volume{v, cv} {
			l, _ := lfs[i].get()
			if l == nil || l.Cid != landHolder || l.Gen != a.gens[i] || l.Exp <= c.now {
				return nil, fail(wire2.EBUSY, "land lease on %s lost", vol.name)
			}
		}
		pr.read = time.Since(tB)
		for _, ch := range part {
			c.applyLand(cc, ch, lt)
		}
		for _, ev := range c.events {
			if ev.By == landHolder {
				ev.Epoch = cv.name // which child landed it (parentChanges)
			}
		}
		if extra != nil {
			extra(c)
		}
		if finish {
			c.finishLand(cv)
			// the child's global trash may have landed: let a reclaimer
			// look once (the keyspace scan finds it)
			c.tx.Add(trashPendKey(v.srv.cfg.Prefix, v.name), 1)
		}
		c.finishUncollapse()
		if !events {
			c.events = nil // staged rows are unreachable: nothing to announce
		} else if len(c.events) == 0 {
			c.events = append(c.events, &wire2.Event{Kind: wire2.EvAttr, Ino: wire2.RootIno, By: a.cid})
		}
		c.flushBatchEvents()
		pr.body = time.Since(tB)
		pr.build = pr.body - pr.read
		if ptx != nil {
			pr.gets, pr.ranges, pr.muts, pr.bytes = ptx.gets.Load(), ptx.ranges.Load(), ptx.muts.Load(), ptx.bytes.Load()
		}
		return nil, nil
	})
	pr.total, pr.changes, pr.attempts = time.Since(tU), len(part), att
	if landProf {
		log.Printf("metad land %s: %v", name, pr)
	}
	return stamp, err
}

// prefetch reads, in a few batched round trips, every parent row the
// transaction's changes replace (MultiGet: range reads over inode-number
// runs and per-directory name runs, a point conflict per key), the
// history-existence checks of the rows that exist (MultiHist), and the
// child's chunk rows of copied versions (in parallel).
func (lt *landTxn) prefetch(c, cc *txc, ct *cacheTx, part []landChange) {
	k := c.k
	iFam, paFam, xFam := len(cat(k.p, pack("i"))), len(cat(k.p, pack("pa"))), len(cat(k.p, pack("xa")))
	var ks []mkey
	var cvf []struct {
		ino, ver uint64
		f        Future
	}
	for _, ch := range part {
		switch ch.key.kind {
		case 'i':
			ks = append(ks, mkey{k.inode(ch.key.ino), iFam})
			if t, _ := decInode(ch.theirs); t != nil && t.NChunks > 0 && !c1Only(t) && t.LR == "" {
				cvf = append(cvf, struct {
					ino, ver uint64
					f        Future
				}{ch.childIno(), t.Ver, ct.Get(cc.k.cver(ch.childIno(), t.Ver))})
			}
		case 'p':
			ks = append(ks, mkey{k.vcur(kPA, ch.key.ino), paFam})
		case 'x':
			ks = append(ks, mkey{k.inode(ch.key.ino), iFam}, mkey{k.vcur(kX, ch.key.ino), xFam})
		case 'd':
			dk := k.dent(ch.key.p, ch.key.name)
			ks = append(ks, mkey{dk, len(dk) - len(tupStr(nil, ch.key.name))})
			if !isTomb(ch.theirs) {
				if ino, _, err := decDent(ch.theirs); err == nil {
					if _, ok := lt.a.theirs[ino]; !ok {
						ks = append(ks, mkey{k.inode(ino), iFam})
					}
				}
			}
		}
	}
	ct.MultiGet(ks)
	for _, x := range cvf {
		if must(x.f) != nil { // a child-owned version: its chunk rows are copied
			b, e := prefixRange(cc.k.chunkPrefix(x.ino, x.ver))
			lt.chunks[[2]uint64{x.ino, x.ver}] = ct.GetRange(b, e, 0)
		}
	}
	if !c.v.hb || !c.v.mvcc || len(c.layers()) != 1 {
		return
	}
	var hs []mkey
	add := func(live []byte, kd vkind, fam []byte, parts ...any) {
		if e, ok := ct.m[string(live)]; ok && e.v == nil {
			return // known absent: uncollapse skips it
		}
		hs = append(hs, mkey{k.vhist(kd, parts...), len(fam)})
	}
	for _, ch := range part {
		switch ch.key.kind {
		case 'i':
			add(k.inode(ch.key.ino), kI, k.vhist(kI), ch.key.ino)
		case 'p':
			add(k.vcur(kPA, ch.key.ino), kPA, k.vhist(kPA), ch.key.ino)
		case 'x':
			add(k.vcur(kX, ch.key.ino), kX, k.vhist(kX), ch.key.ino)
		case 'd':
			add(k.dent(ch.key.p, ch.key.name), kD, k.vhist(kD, ch.key.p), ch.key.p, ch.key.name)
		}
	}
	if len(hs) > 0 {
		c.uc.hist = ct.MultiHist(hs)
	}
}

var _ = bytes.Equal
var _ = json.Marshal
