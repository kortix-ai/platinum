package metad

// Merge publishes (wire2.Req.Merge): many mounts writing disjoint ranges of
// one big file.
//
// A patch publish only applies to the list it was built on. When every
// chunk of a file is shared by writers on several hosts (stripes smaller
// than a chunk), each host's publish found the other's version first: it
// was refused (ESTALE), and the client fetched the other writer's chunks,
// laid its own bytes over them, hashed and uploaded them again and resent,
// usually into yet another new version, holding its file the whole time.
//
// Here the client sends only what it wrote: whole chunks it wrote entirely
// (S, already stored), and for the others the byte ranges and their bytes
// (delta entries). metad applies them to the version current at commit:
// each delta chunk is the current chunk (at the length the new size gives
// it) with the ranges laid over it, stored like any chunk before the commit.
// There is no base to be stale against, so no retry round trip.
// Bytes the client appended go along (Tail): behind the current version, as
// those of an OAppend.
//
// The merged chunks are computed before the transaction (premerge, in
// DoAt) against a snapshot read, so publishes of one file from many hosts
// merge side by side, and remembered per (chunk, current chunk name,
// length); the transaction merges again only the chunks another publish
// changed after that read.

import (
	"bytes"
	"sync"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/clist"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// mergeWidth: merged chunks one publish stores at once (each a PUT that,
// with -durability s3, waits for S3).
const mergeWidth = 128

type mergeKey struct {
	i   int
	cur string
	ln  int64
	at  int64 // where the appended bytes go that it has a part of; 0: it has none
}

// mergeMemo: the merged chunk names of one request (shared by its premerge
// and every attempt of its transaction).
type mergeMemo struct {
	mu sync.Mutex
	m  map[mergeKey]string
}

func newMergeMemo() *mergeMemo { return &mergeMemo{m: map[mergeKey]string{}} }

func (mm *mergeMemo) get(k mergeKey) (string, bool) {
	mm.mu.Lock()
	defer mm.mu.Unlock()
	s, ok := mm.m[k]
	return s, ok
}

func (mm *mergeMemo) put(k mergeKey, sha string) {
	mm.mu.Lock()
	mm.m[k] = sha
	mm.mu.Unlock()
}

// mergeJob: one chunk to compute and store: the current chunk k.cur (or
// inline bytes curB) at length k.ln with ranges rs laid over from data.
type mergeJob struct {
	k    mergeKey
	curB []byte
	rs   []int64
	data []byte
	sha  string
	err  error
	// premerge: the same chunk's merge of an earlier publish still in
	// progress (after), merged on top of; this job's own entry (pend)
	after, pend *pendMerge
}

// pendMerge: a chunk a premerge is merging. Another publish of the same
// chunk that read the same current chunk merges on top of its result
// instead of beside it, so when its transaction finds the earlier publish
// committed, the chunk is already merged (else it merges it again there).
type pendMerge struct {
	root string        // the committed chunk the chain of merges started from
	ln   int64         // the length it is merged at
	done chan struct{} // closed when sha (or failed) is known
	sha  string
	ok   bool
}

type pendKey struct {
	ino uint64
	i   int
}

// deltaSlices validates a merge publish's entries and cuts Data into each
// delta entry's bytes, and the appended ones (tail). Entries ascending by chunk
// and inside Size, ranges inside a chunk ascending and disjoint.
func deltaSlices(r *wire2.Req) (ds [][]byte, tail []byte, err error) {
	if r.BaseRoot != "" || r.BaseVer != 0 || len(r.Chunks) > 0 || r.Size < 0 || len(r.Patch) == 0 {
		return nil, nil, fail(wire2.EINVAL, "merge publish: needs a patch, no base")
	}
	if r.Tail < 0 || r.Tail > min(appendChunkMax, int64(len(r.Data))) {
		return nil, nil, fail(wire2.EINVAL, "merge publish: %d appended bytes of %d (max %d)", r.Tail, len(r.Data), appendChunkMax)
	}
	data := r.Data[:len(r.Data)-int(r.Tail)]
	out := make([][]byte, len(r.Patch))
	off := 0
	prev := -1
	for k, e := range r.Patch {
		if e.I <= prev || e.I >= maxListChunks || int64(e.I)*wire2.ChunkSize >= r.Size {
			return nil, nil, fail(wire2.EINVAL, "merge publish: chunk %d out of order or past size %d", e.I, r.Size)
		}
		prev = e.I
		if !e.M {
			if !validSha(e.S) || len(e.R) > 0 || r.Tail > 0 && int64(e.I+1)*wire2.ChunkSize > r.Size {
				return nil, nil, fail(wire2.EINVAL, "merge publish: bad whole chunk %d", e.I)
			}
			continue
		}
		if e.S != "" || len(e.R)%2 != 0 {
			return nil, nil, fail(wire2.EINVAL, "merge publish: bad delta entry %d", e.I)
		}
		n := 0
		last := int64(-1)
		for j := 0; j < len(e.R); j += 2 {
			a, b := e.R[j], e.R[j+1]
			if a <= last || a < 0 || b <= a || b > wire2.ChunkSize || int64(e.I)*wire2.ChunkSize+b > r.Size {
				return nil, nil, fail(wire2.EINVAL, "merge publish: bad range [%d, %d) in chunk %d", a, b, e.I)
			}
			last = b
			n += int(b - a)
		}
		if off+n > len(data) {
			return nil, nil, fail(wire2.EINVAL, "merge publish: %d data bytes, ranges need more", len(data))
		}
		out[k] = data[off : off+n]
		off += n
	}
	if off != len(data) {
		return nil, nil, fail(wire2.EINVAL, "merge publish: %d data bytes, ranges take %d", len(data), off)
	}
	return out, r.Data[len(data):], nil
}

// mergeBytes: cur at length ln with rs laid over from data.
func mergeBytes(cur []byte, ln int64, rs []int64, data []byte) []byte {
	buf := make([]byte, ln)
	copy(buf, cur)
	off := 0
	for j := 0; j < len(rs); j += 2 {
		a, b := rs[j], rs[j+1]
		copy(buf[a:b], data[off:off+int(b-a)]) // b <= ln (deltaSlices: inside Size)
		off += int(b - a)
	}
	return buf
}

// runMerges computes and stores the jobs, mergeWidth at once.
func (s *Server) runMerges(cs *ChunkStore, org string, jobs []*mergeJob) {
	var wg sync.WaitGroup
	sem := make(chan struct{}, mergeWidth)
	for _, j := range jobs {
		sem <- struct{}{}
		wg.Add(1)
		go func(j *mergeJob) {
			defer func() { <-sem; wg.Done() }()
			if p := j.pend; p != nil {
				defer func() {
					p.sha, p.ok = j.sha, j.err == nil
					close(p.done)
				}()
			}
			if a := j.after; a != nil {
				<-a.done
				if a.ok {
					j.k.cur, j.curB = a.sha, nil // on top of the earlier publish's chunk
				}
			}
			cur := j.curB
			if j.k.cur != "" {
				b, err := s.getChunkRaw(cs, org, j.k.cur)
				if err != nil {
					j.err = err
					return
				}
				cur = b
			}
			buf := mergeBytes(cur, j.k.ln, j.rs, j.data)
			if j.k.cur != "" && bytes.Equal(buf, cur) {
				j.sha = j.k.cur // nothing changed: the current chunk stays
				return
			}
			j.sha = shaHex(buf)
			j.err = cs.putRaw(j.sha, buf)
		}(j)
	}
	wg.Wait()
	s.stats.mergedChunks.Add(int64(len(jobs)))
}

// mergePlan: the list entries of applying merge publish r (ds: its delta
// bytes, tail: its appended ones) to in, the size it has then, and where the
// appended bytes go. Chunks found in the memo are resolved; the others
// come back as jobs (their entries named once the jobs ran). Also re-cuts
// the current last chunk when the file grows past it (a short chunk inside
// a file would read as its old tail), gives the chunks between the current
// end and the new one that r does not name a zero chunk (never a list
// hole), and turns an inline version's bytes into chunk 0.
func (s *Server) mergePlan(c *txc, in *wire2.Inode, r *wire2.Req, ds [][]byte, tail []byte, mm *mergeMemo) (jobs []*mergeJob, ents []clist.Ent, size, at int64, err error) {
	cs := int64(wire2.ChunkSize)
	at = max(in.Size, r.Size)
	size = at + int64(len(tail))
	n := nchunks(size)
	if n > maxListChunks {
		return nil, nil, 0, 0, fail(wire2.EFBIG, "%d chunks (max %d)", n, maxListChunks)
	}
	type delta struct {
		rs   []int64
		data []byte
	}
	want := map[int]delta{} // delta chunks (no ranges: re-cut or zero)
	named := map[int]bool{}
	lo, hi := n, -1
	for k, e := range r.Patch {
		named[e.I] = true
		if !e.M {
			h, _ := clist.Parse(e.S)
			ents = append(ents, clist.Ent{I: e.I, H: h})
			continue
		}
		want[e.I] = delta{e.R, ds[k]}
		lo, hi = min(lo, e.I), max(hi, e.I)
	}
	inline := in.NChunks == 0 && in.Size > 0
	if size > in.Size {
		from := in.NChunks
		if inline {
			from = 1
		}
		if in.Size%cs != 0 {
			from = int(in.Size / cs)
		}
		for k := from; k < n; k++ {
			if !named[k] {
				want[k] = delta{}
				lo, hi = min(lo, k), max(hi, k)
			}
		}
	}
	for p := at; p < size; { // behind what else the publish has there
		i := int(p / cs)
		e := min(int64(i+1)*cs, size)
		d := want[i]
		want[i] = delta{append(d.rs[:len(d.rs):len(d.rs)], p-int64(i)*cs, e-int64(i)*cs), append(d.data[:len(d.data):len(d.data)], tail[p-at:e-at]...)}
		p = e
	}
	var cur []string
	if !inline && in.NChunks > 0 && lo < in.NChunks {
		l, err := c.listRange(in, lo, hi+1)
		if err != nil {
			return nil, nil, 0, 0, fail(wire2.EIO, "merge: list: %v", err)
		}
		cur = l
	}
	// zero chunks this plan stored, by length: claimed once a plan, not once
	// a chunk (a file grown by 1 TiB names one chunk of zeros 262144 times)
	zeros := map[int64]string{}
	for i, d := range want {
		j := &mergeJob{k: mergeKey{i: i, ln: min(cs, size-int64(i)*cs)}, rs: d.rs, data: d.data}
		if len(tail) > 0 && int64(i) >= at/cs {
			j.k.at = at
		}
		if inline && i == 0 {
			j.curB = in.Inline
		} else if i < in.NChunks && i-lo < len(cur) {
			j.k.cur = cur[i-lo]
		}
		if sha, ok := mm.get(j.k); ok {
			h, _ := clist.Parse(sha)
			ents = append(ents, clist.Ent{I: i, H: h})
			continue
		}
		if len(d.rs) == 0 && j.k.cur == "" && j.curB == nil {
			sha, ok := zeros[j.k.ln]
			if !ok {
				zs, err := c.v.chunks()
				if err != nil {
					return nil, nil, 0, 0, fail(wire2.EIO, "merge: zero chunk: %v", err)
				}
				if sha, err = s.zeroChunk(zs, j.k.ln); err != nil {
					return nil, nil, 0, 0, fail(wire2.EIO, "merge: zero chunk: %v", err)
				}
				zeros[j.k.ln] = sha
			}
			h, _ := clist.Parse(sha)
			ents = append(ents, clist.Ent{I: i, H: h})
			continue
		}
		jobs = append(jobs, j)
		ents = append(ents, clist.Ent{I: i}) // named by its job
	}
	return jobs, ents, size, at, nil
}

// mergeOne applies merge publish c.req to the current version as a new
// version (called by publish).
func (c *txc) mergeOne() (*wire2.Resp, error) {
	r := c.req
	ds, tail, err := deltaSlices(r)
	if err != nil {
		return nil, err
	}
	lF := c.heldF()
	in := c.inode(r.Ino)
	if in == nil {
		return nil, fail(wire2.ENOENT, "ino %d", r.Ino)
	}
	if in.Type != "f" {
		return nil, fail(wire2.EISDIR, "publish to non-file")
	}
	if err := c.lockHeld(in, lF); err != nil {
		return nil, err
	}
	mm := newMergeMemo()
	if m, ok := c.v.merges.Load(r); ok {
		mm = m.(*mergeMemo)
	}
	s := c.v.srv
	jobs, ents, size, at, err := s.mergePlan(c, in, r, ds, tail, mm)
	if err != nil {
		return nil, err
	}
	if len(jobs) > 0 { // another publish changed these chunks after the premerge
		cs, err := c.v.chunks()
		if err != nil {
			return nil, err
		}
		s.runMerges(cs, c.v.orgName(), jobs)
		s.stats.mergedInTxn.Add(int64(len(jobs)))
		got := make(map[int]clist.Hash, len(jobs))
		for _, j := range jobs {
			h, perr := clist.Parse(j.sha)
			if j.err != nil || perr != nil {
				return nil, fail(wire2.EIO, "merge chunk %d: %v", j.k.i, cmpErr(j.err, perr))
			}
			mm.put(j.k, j.sha)
			got[j.k.i] = h
		}
		for k := range ents {
			if h, ok := got[ents[k].I]; ok {
				ents[k].H = h
			}
		}
	}
	var base *wire2.Inode
	if in.NChunks > 0 {
		cp := *in
		base = &cp
	}
	prev := in.Ver
	c.statAdd("bytes", size-in.Size)
	c.newVersion(in)
	in.Size = size
	if r.Mtime != 0 {
		in.Mtime = r.Mtime
	} else {
		in.Mtime = c.now
	}
	in.Ctime = c.now
	if err := c.setList(in, base, nchunks(size), ents, true); err != nil {
		return nil, err
	}
	in.Writer = c.cid
	c.putInode(in)
	c.logEvent(&wire2.Event{Kind: wire2.EvPublish, Ino: in.Ino, Inode: in, Prev: prev})
	resp := &wire2.Resp{Inode: in}
	if len(tail) > 0 {
		resp.Off = at
	}
	return resp, nil
}

func cmpErr(a, b error) error {
	if a != nil {
		return a
	}
	return b
}

// premerge computes merge publish req's chunks before its transaction,
// against a snapshot of the current version, so the transaction (and the
// commit slot it holds) does not wait on chunk stores. Best effort: what
// fails is left to the transaction. A chunk another publish is still
// merging from the same current chunk is merged on top of that one's
// result (pendMerge). Not one with appended bytes: they go behind the other
// publish then, so it is merged again there in any case. The returned func
// ends the request's claims (after its transaction).
func (v *Volume) premerge(cid, ep string, req *wire2.Req) (*mergeMemo, func()) {
	mm := newMergeMemo()
	ds, tail, err := deltaSlices(req)
	if err != nil {
		return mm, func() {}
	}
	var jobs []*mergeJob
	v.srv.kv.Read(func(tx Tx) (any, error) {
		c := &txc{v: v, k: v.k, tx: tx, req: req, cid: cid, ep: ep, now: time.Now().UnixNano()}
		in := c.inode(req.Ino)
		if in == nil || in.Type != "f" {
			return nil, nil
		}
		jobs, _, _, _, _ = v.srv.mergePlan(c, in, req, ds, tail, mm)
		return nil, nil
	})
	if len(jobs) == 0 {
		return mm, func() {}
	}
	cs, err := v.chunks()
	if err != nil {
		return mm, func() {} // left to the transaction
	}
	type own struct {
		pk pendKey
		e  *pendMerge
	}
	var mine []own
	v.pmu.Lock()
	if v.pend == nil {
		v.pend = map[pendKey]*pendMerge{}
	}
	for _, j := range jobs {
		if j.curB != nil {
			continue
		}
		pk := pendKey{req.Ino, j.k.i}
		e := &pendMerge{root: j.k.cur, ln: j.k.ln, done: make(chan struct{})}
		if p := v.pend[pk]; p != nil && p.ln == j.k.ln && j.k.at == 0 {
			if r := p.result(); p.root == j.k.cur || (r != "" && r == j.k.cur) {
				j.after, e.root = p, p.root
			}
		}
		v.pend[pk], j.pend = e, e
		mine = append(mine, own{pk, e})
	}
	v.pmu.Unlock()
	v.srv.runMerges(cs, v.orgName(), jobs)
	for _, j := range jobs {
		if j.err == nil {
			mm.put(j.k, j.sha)
		}
	}
	return mm, func() {
		v.pmu.Lock()
		for _, o := range mine {
			if v.pend[o.pk] == o.e {
				delete(v.pend, o.pk)
			}
		}
		v.pmu.Unlock()
	}
}

// result: the merged chunk's name once it is known ("" before, or if it
// failed).
func (p *pendMerge) result() string {
	select {
	case <-p.done:
		if p.ok {
			return p.sha
		}
	default:
	}
	return ""
}

// zeroChunk: the name of ln zero bytes, stored. Stored on every use, never
// named from a cache: a file naming it relies on it as on a dedupe hit, so
// each use claims it (recipes.go). putRaw of bytes the store holds is that
// claim: it refreshes an old recipe, puts back one the sweep took, and
// stores again a local copy that is gone. Once a merge plan a length
// (mergePlan): a chunk of a file grown with no bytes written in it.
func (s *Server) zeroChunk(cs *ChunkStore, ln int64) (string, error) {
	s.stats.zeroClaims.Add(1)
	b := make([]byte, ln)
	sha := shaHex(b)
	if err := cs.putRaw(sha, b); err != nil {
		return "", err
	}
	return sha, nil
}
