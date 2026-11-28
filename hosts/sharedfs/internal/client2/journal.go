package client2

// The journal of a lease: every op applied locally under the lease is
// written here (write(2), so it survives a crash of this process) BEFORE
// the op is acknowledged to the application, together with its inline data.
// The flusher records each batch it sends (request id + the journal range
// it covers) before sending it, and each commit after the reply. On restart
// the journal is replayed (replayJournals): sends are re-sent with their
// original request ids, so a batch that did commit before the crash is
// answered from metad's idempotency record instead of being applied twice.
//
// File: <cache>/journal-<vol>-<dir>-<gen>.jsonl, one JSON object per line.

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

type jheader struct {
	Vol string `json:"vol"`
	Cid string `json:"cid"`
	Ep  string `json:"ep"`
	Dir uint64 `json:"dir"`
	Gen uint64 `json:"gen"`
	// R (mapped journals): which reset of the file this header starts. Every
	// later line carries the same value in its "r"; replay stops at the first
	// line with another value (bytes of an earlier fill that a reset left in
	// place) or that does not parse.
	R uint64 `json:"r,omitempty"`
}

type jsend struct {
	ID uint64 `json:"id"`
	A  uint64 `json:"a"` // covers ops with A < seq ≤ B
	B  uint64 `json:"b"`
}

type jline struct {
	H    *jheader   `json:"h,omitempty"`
	S    uint64     `json:"s,omitempty"`  // op seq (a later line with the same seq amends it)
	Op   *wire2.Req `json:"op,omitempty"` // Data travels in D
	D    []byte     `json:"d,omitempty"`
	X    []uint64   `json:"x,omitempty"` // cancelled seqs
	Send *jsend     `json:"send,omitempty"`
	C    uint64     `json:"c,omitempty"` // committed through seq
	R    uint64     `json:"r,omitempty"` // = the header's R (mapped journals)
}

type journal struct {
	f     *os.File
	path  string
	hdr   jheader
	dirty bool // written since the last fsync (lease.mu)
	// syncErr: an fsync of this file failed (lease.mu). A failed fsync may
	// have dropped dirty pages, and a later fsync that returns 0 does not
	// mean they were written: every later sync reports this error until the
	// journal is reopened and rewritten (a new lease opens a new journal).
	syncErr error
	syncFn  func() error // tests only: replaces f.Sync
	size    int64
	// mm: the file mapped MAP_SHARED (exp "mmapjournal"): a line is a copy
	// into the page cache, no write(2). The pages belong to the file, so a
	// crash of this process keeps them exactly like a write would; the
	// file's tail past size is zeros (replay stops at the first NUL).
	mm  []byte
	buf []byte
}

const journalMapInit = 4 << 20

func journalPath(cache, vol string, dir, gen uint64) string {
	return filepath.Join(cache, fmt.Sprintf("journal-%s-%d-%d.jsonl", vol, dir, gen))
}

func openJournal(cache string, h jheader, mapped bool) (*journal, error) {
	p := journalPath(cache, h.Vol, h.Dir, h.Gen)
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		return nil, err
	}
	j := &journal{f: f, path: p, hdr: h}
	if mapped {
		j.hdr.R = 1
		h.R = 1
		if err := j.mapTo(journalMapInit); err != nil {
			f.Close()
			return nil, err
		}
	}
	if err := j.write(jline{H: &h}); err != nil {
		f.Close()
		return nil, err
	}
	if err := f.Sync(); err != nil { // the header names the epoch replay must act as
		f.Close()
		return nil, err
	}
	j.dirty = false
	return j, nil
}

// takeSync: whether a sync is due (lease.mu held). A failed sync is sticky.
func (j *journal) takeSync() (bool, error) {
	if j.syncErr != nil {
		return false, j.syncErr
	}
	if !j.dirty {
		return false, nil
	}
	j.dirty = false
	return true, nil
}

// doSync fsyncs the file (lease.mu not held).
func (j *journal) doSync() error {
	if j.syncFn != nil {
		return j.syncFn()
	}
	return j.f.Sync()
}

// syncDone records the outcome of doSync (lease.mu held).
func (j *journal) syncDone(err error) error {
	if err != nil && j.syncErr == nil {
		j.syncErr = err
		j.dirty = true
	}
	return j.syncErr
}

// write appends one line (lease.mu held). The bytes are in the page cache
// when it returns: a crash of this process keeps them, a crash of the host
// keeps what the last sync covered.
func (j *journal) write(v jline) error {
	defer track("c:journal").done()
	v.R = j.hdr.R
	b, err := appendJline(j.buf[:0], &v)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	if cap(b) <= 1<<20 {
		j.buf = b // reused for the next line (lease.mu held)
	}
	j.dirty = true
	if j.mm != nil {
		if j.size+int64(len(b)) > int64(len(j.mm)) {
			if err := j.mapTo(2 * (j.size + int64(len(b)))); err != nil {
				return err
			}
		}
		copy(j.mm[j.size:], b)
		j.size += int64(len(b))
		return nil
	}
	n, err := j.f.Write(b)
	j.size += int64(n)
	return err
}

// mapTo grows the file to n bytes and maps all of it.
func (j *journal) mapTo(n int64) error {
	if err := j.f.Truncate(n); err != nil {
		return err
	}
	m, err := journalMmap(j.f, int(n))
	if err != nil {
		return err
	}
	if j.mm != nil {
		journalMunmap(j.mm)
	}
	j.mm = m
	populate(m[min(int(j.size), len(m)):])
	return nil
}

// reset empties the journal when nothing is pending (lease.mu held).
func (j *journal) reset() {
	if j.size < 1<<20 {
		return
	}
	if j.mm != nil {
		// a new header (next R) over the start; the older lines after it
		// stay in place and replay stops at them (their R differs). A crash
		// mid-header leaves a first line that does not parse: an empty
		// journal, and nothing is pending when this runs.
		j.hdr.R++
		j.size = 0
		j.write(jline{H: &j.hdr})
		return
	}
	if j.f.Truncate(0) == nil {
		j.f.Seek(0, 0)
		j.size = 0
		j.write(jline{H: &j.hdr})
	}
}

func (j *journal) close(remove bool) {
	if j.mm != nil {
		journalMunmap(j.mm)
		j.mm = nil
	}
	j.f.Close()
	if remove {
		os.Remove(j.path)
	}
}

// ---- replay on restart ----

type jstate struct {
	hdr    *jheader
	ops    map[uint64]wire2.Req
	cancel map[uint64]bool
	sends  []jsend
	commit uint64
}

func readJournal(path string) (*jstate, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if i := bytes.IndexByte(data, 0); i >= 0 {
		data = data[:i] // a mapped journal's unused tail
	}
	st := &jstate{ops: map[uint64]wire2.Req{}, cancel: map[uint64]bool{}}
	sc := bufio.NewScanner(bytes.NewReader(data))
	sc.Buffer(make([]byte, 1<<20), 64<<20)
	for sc.Scan() {
		var l jline
		if json.Unmarshal(sc.Bytes(), &l) != nil {
			if st.hdr != nil && st.hdr.R != 0 {
				break // mapped: a torn line ends this fill, older bytes follow
			}
			continue // a torn last line (host crash mid-write)
		}
		if st.hdr != nil && st.hdr.R != 0 && l.H == nil && l.R != st.hdr.R {
			break // bytes of an earlier fill (before a reset)
		}
		switch {
		case l.H != nil:
			if st.hdr != nil {
				break // a header after the first: an earlier fill's
			}
			st.hdr = l.H
		case l.Op != nil && l.S != 0:
			op := *l.Op
			op.Data = l.D
			if len(l.D) == 0 && op.DataLen > 0 {
				// an amend that kept the data of the line it amends
				prev, ok := st.ops[l.S]
				if !ok || len(prev.Data) != op.DataLen {
					break // cannot happen: lines are written in order
				}
				op.Data = prev.Data
			}
			op.DataLen = 0
			st.ops[l.S] = op
		case len(l.X) > 0:
			for _, s := range l.X {
				st.cancel[s] = true
			}
		case l.Send != nil:
			st.sends = append(st.sends, *l.Send)
		case l.C != 0:
			if l.C > st.commit {
				st.commit = l.C
			}
		}
	}
	return st, sc.Err()
}

// pending: the ops never confirmed committed, grouped by the batch request
// they were last sent in (id 0 = never sent), in journal order.
func (st *jstate) pending() (groups []jgroup) {
	var seqs []uint64
	for s := range st.ops {
		if s > st.commit && !st.cancel[s] {
			seqs = append(seqs, s)
		}
	}
	sort.Slice(seqs, func(i, j int) bool { return seqs[i] < seqs[j] })
	sentIn := func(s uint64) uint64 {
		var id uint64
		for _, sd := range st.sends { // a later send of a seq (after a split) wins
			if sd.A < s && s <= sd.B {
				id = sd.ID
			}
		}
		return id
	}
	for _, s := range seqs {
		id := sentIn(s)
		if n := len(groups); n > 0 && groups[n-1].id == id {
			groups[n-1].seqs = append(groups[n-1].seqs, s)
			groups[n-1].ops = append(groups[n-1].ops, st.ops[s])
			continue
		}
		groups = append(groups, jgroup{id: id, seqs: []uint64{s}, ops: []wire2.Req{st.ops[s]}})
	}
	return groups
}

type jgroup struct {
	id   uint64
	seqs []uint64
	ops  []wire2.Req
}

// replayJournals: ops a previous run of this mount applied locally (and
// acknowledged) but never saw committed. They are re-sent as the previous
// process's epoch: metad commits them iff that lease is still intact, i.e.
// nobody else changed the subtree since (sticky leases, metad/lease.go);
// otherwise the server state wins and every op is reported lost.
func (c *Client) replayJournals() {
	files, _ := filepath.Glob(filepath.Join(c.cfg.Cache, "journal-"+c.cfg.Vol+"-*.jsonl"))
	sort.Strings(files)
	for _, f := range files {
		c.replayJournal(f)
	}
}

func (c *Client) replayJournal(path string) {
	st, err := readJournal(path)
	if err != nil {
		c.logf("journal %s: %v (kept)", path, err)
		return
	}
	groups := st.pending()
	if len(groups) == 0 {
		os.Remove(path)
		return
	}
	var dir, gen uint64
	fmt.Sscanf(strings.TrimPrefix(strings.TrimSuffix(filepath.Base(path), ".jsonl"), "journal-"+c.cfg.Vol+"-"), "%d-%d", &dir, &gen)
	if st.hdr == nil || st.hdr.Cid != c.cfg.ID {
		var all []lostEntry
		for _, g := range groups {
			for i := range g.ops {
				all = append(all, lostEntry{g.seqs[i], g.ops[i]})
			}
		}
		c.reportLoss(dir, gen, all, "journal without a header for this client id (older client version): not replayable")
		os.Remove(path)
		return
	}
	ep := st.hdr.Ep
	// publishes whose chunks never reached metad cannot be replayed: the
	// bytes were in this process's memory only
	var shas []string
	for _, g := range groups {
		for _, op := range g.ops {
			shas = append(shas, op.Chunks...)
			for _, p := range op.Patch {
				if p.S != "" {
					shas = append(shas, p.S)
				}
			}
		}
	}
	missing := map[string]bool{}
	if len(shas) > 0 {
		ctx, cancel := c.reqCtx()
		miss, err := c.st.missing(ctx, shas)
		cancel()
		if err != nil {
			c.logf("journal %s: chunk check failed: %v (kept for the next start)", path, err)
			return
		}
		for _, s := range miss {
			missing[s] = true
		}
	}
	bad := unreplayable(groups, missing)
	var chunkLost []lostEntry
	for _, g := range groups {
		for i, op := range g.ops {
			if bad[g.seqs[i]] {
				chunkLost = append(chunkLost, lostEntry{g.seqs[i], op})
			}
		}
	}
	replayed := 0
	t0 := time.Now()
	rd := &replayDrops{path: c.journalPaths(dir, groups)}
	for gi, g := range groups {
		var ops []wire2.Req
		var seqs []uint64
		for i, op := range g.ops {
			if bad[g.seqs[i]] {
				continue
			}
			if root, ok := rd.deps.buildsOn(&op); ok { // builds on an op refused in an earlier group
				rd.drop(g.seqs[i], op, root)
				continue
			}
			ops = append(ops, op)
			seqs = append(seqs, g.seqs[i])
		}
		// (a dropped publish loses only that file version's bytes; the
		// other ops of the group stay valid)
		if len(ops) == 0 {
			continue
		}
		id := g.id
		if id == 0 {
			id = c.k.nextID.Add(1)
		}
		done, r, errno := c.replayBatch(dir, gen, ep, id, ops, seqs, rd)
		replayed += len(done)
		if errno == 0 {
			continue
		}
		if errno == syscall.ETIMEDOUT {
			c.logf("journal %s: replay timed out (kept for the next start)", path)
			return
		}
		committed := map[uint64]bool{} // committed before the rejection
		for _, sq := range done {
			committed[sq] = true
		}
		why := fmt.Sprintf("replay rejected: errno %d %s", errno, detail(respOf(r)))
		if errno == syscall.ESTALE {
			why = "lease broken: another client changed the subtree after this client's lease expired (server state wins)"
		}
		// the lease as a whole was refused: this group's uncommitted ops
		// and every later group's
		var lost []lostEntry
		for _, gg := range groups[gi:] {
			for i := range gg.ops {
				if !bad[gg.seqs[i]] && !committed[gg.seqs[i]] && !rd.seen[gg.seqs[i]] { // (bad: reported below)
					lost = append(lost, lostEntry{gg.seqs[i], gg.ops[i]})
				}
			}
		}
		c.reportLoss(dir, gen, dedupLost(lost), why)
		break
	}
	rd.report(c, dir, gen)
	if len(chunkLost) > 0 {
		c.reportLoss(dir, gen, chunkLost, "chunk data was not uploaded before the client stopped (a file created in the same lease goes with its content, and so do later ops on it)")
	}
	c.callLD(wire2.ReqL{Req: wire2.Req{Op: wire2.OUnlease, Ino: dir}, Gen: gen, ReclaimEp: ep}, time.Now().Add(c.cfg.ReqTimeout))
	if replayed > 0 {
		c.stats.replayedOps.Add(int64(replayed))
		c.logf("REPLAYED %d acknowledged ops from the previous run's journal (lease dir=%d gen=%d epoch=%s) in %v",
			replayed, dir, gen, ep, time.Since(t0).Round(time.Millisecond))
	}
	os.Remove(path)
}

// unreplayable: the journal seqs that cannot be replayed. A publish whose
// chunks never reached metad (the bytes were in the dead process's memory)
// is one. Atomic create: if it was the first publish of a file created in
// these pending ops, that file must not appear without it, so its create
// and every later op naming the file (followed through renames) go too.
func unreplayable(groups []jgroup, missing map[string]bool) map[uint64]bool {
	if len(missing) == 0 {
		return nil
	}
	bad := map[uint64]bool{}
	created, published, gone := map[uint64]bool{}, map[uint64]bool{}, map[uint64]bool{}
	for _, g := range groups {
		for i, op := range g.ops {
			switch op.Op {
			case wire2.OCreate:
				created[op.NewIno] = true
			case wire2.OPublish:
				for _, s := range op.Chunks {
					if missing[s] {
						bad[g.seqs[i]] = true
					}
				}
				for _, p := range op.Patch {
					if missing[p.S] {
						bad[g.seqs[i]] = true
					}
				}
				if bad[g.seqs[i]] && created[op.Ino] && !published[op.Ino] {
					gone[op.Ino] = true
				}
				published[op.Ino] = true
			}
		}
	}
	if len(gone) == 0 {
		return bad
	}
	type pname struct {
		p uint64
		n string
	}
	at := map[pname]uint64{} // names of the pending creates, as the ops move them
	for _, g := range groups {
		for i, op := range g.ops {
			k := pname{op.Parent, op.Name}
			var inos []uint64
			switch op.Op {
			case wire2.OCreate:
				at[k] = op.NewIno
				inos = []uint64{op.NewIno}
			case wire2.OPublish, wire2.OSetattr:
				inos = []uint64{op.Ino}
			case wire2.OLink:
				at[k] = op.Ino
				inos = []uint64{op.Ino}
			case wire2.OUnlink:
				inos = []uint64{at[k]}
				delete(at, k)
			case wire2.ORename:
				k2 := pname{op.Parent2, op.Name2}
				a, b := at[k], at[k2]
				inos = []uint64{a}
				if op.Flags&2 != 0 { // RENAME_EXCHANGE
					inos = append(inos, b)
					at[k], at[k2] = b, a
				} else {
					delete(at, k)
					at[k2] = a
				}
			}
			for _, ino := range inos {
				if gone[ino] {
					bad[g.seqs[i]] = true
				}
			}
		}
	}
	return bad
}

func dedupLost(in []lostEntry) []lostEntry {
	seen := map[uint64]bool{}
	out := in[:0]
	for _, e := range in {
		if !seen[e.seq] {
			seen[e.seq] = true
			out = append(out, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].seq < out[j].seq })
	return out
}

// replayBatch sends a journal group as batch id. An op metad finds outside
// the lease (FailOutside: an inode whose stored parent is elsewhere) is
// applied in shared mode between the batches before and after it, as the
// flusher does (sendAround). An op metad refuses for any other reason (the
// batch is atomic: nothing committed) is dropped with the ops that build on
// it, as the flusher does (dropAround), and the rest is sent again. done:
// the seqs committed; an error means the batch as a whole was refused.
func (c *Client) replayBatch(dir, gen uint64, ep string, id uint64, ops []wire2.Req, seqs []uint64, rd *replayDrops) (done []uint64, r *wire2.RespL, errno syscall.Errno) {
	send := func(id uint64, ops []wire2.Req) (*wire2.RespL, syscall.Errno) {
		return c.callLD(wire2.ReqL{Req: wire2.Req{Op: wire2.OBatch, ID: id}, Lease: dir, Gen: gen, Ops: ops, ReclaimEp: ep}, time.Now().Add(4*c.cfg.ReqTimeout))
	}
	for len(ops) > 0 {
		r, errno = send(id, ops)
		if errno == 0 {
			return append(done, seqs...), r, 0
		}
		if r == nil || r.FailAt < 0 || r.FailAt >= len(ops) {
			return done, r, errno
		}
		refused := !r.FailOutside && errno != syscall.ESTALE && strings.HasPrefix(r.Detail, "batch op ")
		if !r.FailOutside && !refused {
			return done, r, errno
		}
		k := r.FailAt
		why := fmt.Sprintf("replay refused: errno %d %s", errno, r.Detail)
		if k > 0 {
			if r, errno = send(id, ops[:k]); errno != 0 {
				return done, r, errno
			}
			done = append(done, seqs[:k]...)
		}
		op := ops[k]
		if refused {
			stale := staleTarget(&op, errno)
			rd.root(seqs[k], op, stale, why)
			var keep []wire2.Req
			var keepSeqs []uint64
			for i := k + 1; i < len(ops); i++ {
				if root, ok := rd.deps.buildsOn(&ops[i]); ok {
					rd.drop(seqs[i], ops[i], root)
					continue
				}
				keep = append(keep, ops[i])
				keepSeqs = append(keepSeqs, seqs[i])
			}
			ops, seqs = keep, keepSeqs
			id = c.k.nextID.Add(1)
			continue
		}
		op.ID, op.DataLen = 0, 0
		rr, e := c.call(op)
		if e == syscall.EBUSY || (e != 0 && rr == nil) {
			e = syscall.ETIMEDOUT // transient: the journal is kept for the next start
		}
		if e != 0 && !(op.Op == wire2.OLink && e == syscall.EEXIST && rr != nil && rr.Inode != nil && rr.Inode.Ino == op.Ino) {
			out := &wire2.RespL{}
			if rr != nil {
				out.Resp = *rr
			}
			return done, out, e
		}
		c.stats.sharedOutside.Add(1)
		done = append(done, seqs[k])
		ops, seqs = ops[k+1:], seqs[k+1:]
		id = c.k.nextID.Add(1)
	}
	return done, nil, 0
}

// replayDrops: the ops a replay dropped because metad refused them or
// because they build on a refused one (dropDeps), each with the refusal it
// goes with. A refusal because the op's inode is gone (staleTarget) has
// nothing left to change: logged and counted, not reported lost.
type replayDrops struct {
	deps  dropDeps
	path  func(op *wire2.Req) string
	seen  map[uint64]bool        // seqs dropped
	roots map[uint64]*replayDrop // refused ops by seq
	ents  []*replayDrop
}

type replayDrop struct {
	lostEntry
	why   string
	stale bool
}

func (rd *replayDrops) add(d *replayDrop) {
	if rd.seen == nil {
		rd.seen, rd.roots = map[uint64]bool{}, map[uint64]*replayDrop{}
	}
	rd.seen[d.seq] = true
	rd.ents = append(rd.ents, d)
}

// root: metad refused op (seq).
func (rd *replayDrops) root(seq uint64, op wire2.Req, stale bool, why string) {
	rd.deps.seed(&op, seq, stale)
	d := &replayDrop{lostEntry{seq, op}, why, stale}
	rd.add(d)
	rd.roots[seq] = d
}

// drop: op (seq) builds on the refused op with seq root.
func (rd *replayDrops) drop(seq uint64, op wire2.Req, root uint64) {
	cs := rd.roots[root]
	rd.add(&replayDrop{lostEntry{seq, op}, fmt.Sprintf("builds on refused op seq %d (%s %s): %s", cs.seq, cs.op.Op, rd.path(&cs.op), cs.why), cs.stale})
}

// report logs every dropped op with its path; those not stale are
// reported lost (loss.go), one record per op with its own reason.
func (rd *replayDrops) report(c *Client, dir, gen uint64) {
	for _, d := range rd.ents {
		p := rd.path(&d.op)
		if d.stale {
			c.stats.droppedStale.Add(1)
			c.logf("journal replay lease dir=%d gen=%d: dropped %s %s (seq %d): its inode is gone (%s)", dir, gen, d.op.Op, p, d.seq, d.why)
			continue
		}
		c.logf("journal replay lease dir=%d gen=%d: dropped %s %s (seq %d): %s", dir, gen, d.op.Op, p, d.seq, d.why)
		c.reportLoss(dir, gen, []lostEntry{d.lostEntry}, d.why+" (only this op and the ops building on it; the rest of the journal committed)")
	}
}

// journalPaths names an op's target for the replay's log: the lease dir's
// path (this mount's caches if they know it, else "dir <ino>") joined with
// the names the journal's own ops gave the inodes below it.
func (c *Client) journalPaths(dir uint64, groups []jgroup) func(op *wire2.Req) string {
	type pname struct {
		p uint64
		n string
	}
	up := map[uint64]pname{}
	at := map[pname]uint64{}
	for _, g := range groups {
		for _, op := range g.ops {
			k := pname{op.Parent, op.Name}
			switch op.Op {
			case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OMknod:
				if op.NewIno != 0 {
					up[op.NewIno], at[k] = k, op.NewIno
				}
			case wire2.OLink:
				up[op.Ino], at[k] = k, op.Ino
			case wire2.ORename:
				k2 := pname{op.Parent2, op.Name2}
				if ino := at[k]; ino != 0 {
					delete(at, k)
					up[ino], at[k2] = k2, ino
				}
			}
		}
	}
	base := c.inoPath(dir)
	if base == "" {
		base = fmt.Sprintf("dir %d", dir)
	}
	var name func(ino uint64) string
	name = func(ino uint64) string {
		var parts []string
		for steps := 0; ino != dir && steps < 256; steps++ {
			pn, ok := up[ino]
			if !ok {
				if p := c.inoPath(ino); p != "" {
					return p + "/" + strings.Join(reverse(parts), "/")
				}
				return ""
			}
			parts = append(parts, pn.n)
			ino = pn.p
		}
		if ino != dir {
			return ""
		}
		return strings.TrimSuffix(base, "/") + "/" + strings.Join(reverse(parts), "/")
	}
	return func(op *wire2.Req) string {
		var s string
		if op.Name != "" && op.Parent != 0 && op.Op != wire2.OSetxattr && op.Op != wire2.ORemovexattr {
			if pp := name(op.Parent); pp != "" {
				s = strings.TrimSuffix(pp, "/") + "/" + op.Name
			} else {
				s = fmt.Sprintf("ino %d/%s", op.Parent, op.Name)
			}
			if op.Op == wire2.ORename {
				if pp := name(op.Parent2); pp != "" {
					s += " -> " + strings.TrimSuffix(pp, "/") + "/" + op.Name2
				} else {
					s += fmt.Sprintf(" -> ino %d/%s", op.Parent2, op.Name2)
				}
			}
			return s
		}
		if p := name(op.Ino); p != "" {
			return strings.TrimSuffix(p, "/")
		}
		return fmt.Sprintf("ino %d", op.Ino)
	}
}

func reverse(s []string) []string {
	out := make([]string, len(s))
	for i, x := range s {
		out[len(s)-1-i] = x
	}
	return out
}
