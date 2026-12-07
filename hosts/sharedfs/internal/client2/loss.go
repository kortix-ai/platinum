package client2

// Loss reports. An acknowledged op that metad will never apply (its lease
// was broken by another client's change after it expired) is never dropped
// silently: it is logged, counted, written durably to
// <cache>/lost/lost-<vol>-<dir>-<gen>-<unix ns>.jsonl, and passed to
// Config.OnLoss. Open files of the affected inodes return EIO until closed;
// the cached subtree is dropped and revalidated from metad, so the mount
// keeps working (no inode stays broken until a restart).

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// LostOp is one acknowledged op that was not applied.
type LostOp struct {
	Vol     string `json:"vol"`
	Lease   uint64 `json:"lease"`
	Gen     uint64 `json:"gen"`
	Seq     uint64 `json:"seq"` // journal seq (order of acknowledgement within the lease)
	Op      string `json:"op"`
	Parent  uint64 `json:"p,omitempty"`
	Name    string `json:"n,omitempty"`
	Parent2 uint64 `json:"p2,omitempty"`
	Name2   string `json:"n2,omitempty"`
	Ino     uint64 `json:"ino,omitempty"`
	NewIno  uint64 `json:"ni,omitempty"`
	Size    int64  `json:"s,omitempty"`
	AckNs   int64  `json:"ack_ns"` // when it was acknowledged (applied locally)
	Reason  string `json:"reason"`
	Time    int64  `json:"t"` // when the loss was detected
}

type lostEntry struct {
	seq uint64
	op  wire2.Req
}

// reportLoss records ops that will never be applied. The record is on disk
// (fsynced) before this returns.
func (c *Client) reportLoss(dir, gen uint64, ents []lostEntry, why string) []LostOp {
	if len(ents) == 0 {
		return nil
	}
	now := time.Now().UnixNano()
	recs := make([]LostOp, len(ents))
	for i, e := range ents {
		r := e.op
		recs[i] = LostOp{Vol: c.cfg.Vol, Lease: dir, Gen: gen, Seq: e.seq, Op: r.Op, Parent: r.Parent, Name: r.Name,
			Parent2: r.Parent2, Name2: r.Name2, Ino: r.Ino, NewIno: r.NewIno, Size: r.Size, AckNs: r.WallNs, Reason: why, Time: now}
	}
	ldir := filepath.Join(c.cfg.Cache, "lost")
	os.MkdirAll(ldir, 0o700)
	p := filepath.Join(ldir, fmt.Sprintf("lost-%s-%d-%d-%d.jsonl", c.cfg.Vol, dir, gen, now))
	if f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
		for i := range recs {
			b, _ := json.Marshal(&recs[i])
			f.Write(append(b, '\n'))
		}
		f.Sync()
		f.Close()
	} else {
		c.logf("loss report file %s: %v (the log below is the record)", p, err)
	}
	var names []string
	for i, r := range recs {
		if i == 12 {
			names = append(names, fmt.Sprintf("... %d more", len(recs)-12))
			break
		}
		s := r.Op + " " + r.Name
		if r.Op == wire2.ORename {
			s += "->" + r.Name2
		}
		if r.Op == wire2.OPublish || r.Op == wire2.OSetattr {
			s = fmt.Sprintf("%s ino=%d", r.Op, r.Ino)
		}
		names = append(names, s)
	}
	c.logf("LOST %d ACKNOWLEDGED OPS (lease dir=%d gen=%d): %s; ops: %s; record: %s", len(recs), dir, gen, why, strings.Join(names, ", "), p)
	c.stats.lostOps.Add(int64(len(recs)))
	c.lmu.Lock()
	c.losses = append(c.losses, recs...)
	if len(c.losses) > 100000 {
		c.losses = c.losses[len(c.losses)-100000:]
	}
	c.lmu.Unlock()
	if c.cfg.OnLoss != nil {
		c.cfg.OnLoss(recs)
	}
	return recs
}

// Losses returns every loss reported by this client process so far.
func (c *Client) Losses() []LostOp {
	c.lmu.Lock()
	defer c.lmu.Unlock()
	return append([]LostOp(nil), c.losses...)
}

// leaseLost: metad will not apply l's queued ops (lease broken). Report
// them, fail the affected open files, drop the cached subtree.
// From the renewer (fromFlusher=false) with a batch in flight, the verdict
// waits for that batch's answer: it may have committed before the break.
func (c *Client) leaseLost(l *lease, why string, fromFlusher bool) {
	l.mu.Lock()
	if l.lost || l.finished {
		l.mu.Unlock()
		return
	}
	if !fromFlusher && l.inflight != nil {
		if l.pendingLoss == "" {
			l.pendingLoss = why
		}
		l.mu.Unlock()
		return
	}
	var ents []lostEntry
	for i, op := range l.inflight {
		ents = append(ents, lostEntry{l.inflightSeq[i], op})
	}
	for i, op := range l.ops {
		if op.Op != "" {
			ents = append(ents, lostEntry{l.seqs[i], op})
		}
	}
	if l.active {
		l.subRecalled()
	}
	l.lost, l.active = true, false
	l.inflight, l.inflightSeq = nil, nil
	l.ops, l.seqs, l.bytes = nil, nil, 0
	l.held, l.firstPub, l.blockedOn = map[uint64]time.Time{}, map[uint64]int{}, 0
	if l.timer != nil {
		l.timer.Stop()
		l.timer = nil
	}
	loaded := l.loaded
	l.loaded = map[uint64]bool{}
	touched := l.touched
	l.touched = nil
	ups := l.waitUp
	l.waitUp, l.waitNeeds = map[int]chan error{}, map[int][]string{}
	j := l.j
	l.j = nil
	l.cond.Broadcast()
	l.mu.Unlock()
	_ = ups                    // the uploads finish on their own (unreferenced chunks)
	c.endDeleg(l, true, false) // the locks served under it are lost (dlocks.go)

	for _, e := range ents {
		switch e.op.Op {
		case wire2.OCreate, wire2.OSymlink, wire2.OLink, wire2.OMknod:
			ino := e.op.NewIno
			if e.op.Op == wire2.OLink {
				ino = e.op.Ino
			}
			c.noteLostName(e.op.Parent, e.op.Name, ino)
		case wire2.ORename:
			c.noteLostName(e.op.Parent2, e.op.Name2, c.childAny(e.op.Parent2, e.op.Name2))
		}
	}
	c.reportLoss(l.dir, l.gen, ents, why)
	if j != nil { // the loss record is durable: the journal is done
		j.close(true)
	}
	c.closeLease(l)
	affected := map[uint64]bool{}
	for _, ino := range touched {
		affected[ino] = true
	}
	for _, e := range ents {
		for _, ino := range []uint64{e.op.Ino, e.op.NewIno} {
			if ino != 0 {
				affected[ino] = true
			}
		}
	}
	d := c.dl
	d.lmu.Lock()
	if d.leases[l.dir] == l {
		delete(d.leases, l.dir)
	}
	d.hot[l.dir] = time.Now().Add(30 * time.Second) // someone else works here
	d.lmu.Unlock()
	select {
	case <-l.done:
	default:
		close(l.done)
	}
	// open files of affected inodes: EIO until closed; caches revalidate
	c.mu.Lock()
	var lostFiles []*fileData
	for ino := range affected {
		if fd := c.files[ino]; fd != nil {
			lostFiles = append(lostFiles, fd)
			delete(c.files, ino)
		}
		delete(c.inodes, ino)
	}
	for dir := range loaded {
		delete(c.dirs, dir)
		delete(c.inodes, dir)
	}
	c.mu.Unlock()
	for _, fd := range lostFiles {
		fd.markLost()
	}
	for dir := range loaded {
		c.dirChanged(dir)
	}
	go c.callL(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: l.dir}, Gen: l.gen})
	for ino := range loaded {
		c.notif.allEntries(ino)
		c.notif.content(ino)
	}
	for ino := range affected {
		c.notif.content(ino)
	}
	c.invalidateLoaded(l, nil) // negative entries handed out under the lease
	c.stats.leaseLosses.Add(1)
}
