package metad

// Byte quotas and usage of a volume.
//
// Usage. ("stat", "bytes") and ("stat", "files") are kept exact by every
// mutation in its own transaction (statAdd): the logical bytes of the
// volume's files (their sizes) and its inode count, the root left out.
// Stored bytes (what the file contents take in the chunk store, each
// distinct chunk once) are measured by a scan of the live inodes
// (storedScan), off the op path, at most every storedEvery per volume and
// only after the volume changed.
//
// Quota. The control plane sets a volume's byte quota (quotaKey, outside
// the volume's own keys, so it can be set before the first mount). Writes
// never ask metad: each client holds a byte budget, a grant, and grows
// files out of it locally (client2/quota.go). OQuota hands out grants:
//
//   - a client reports QUsed, the bytes of growth it has consumed in total
//     (a counter it never lowers), and QWant, the bytes more it wants;
//   - ("qa", cid) is the growth metad has applied for that client: every
//     mutation that grows the volume adds its growth to it (statAdd, an
//     atomic add: no read, no conflict), and only while the volume has a
//     quota (quotaMax, cached);
//   - ("qh", cid) is the client's grant G and its expiry. What the client
//     may still add to the volume is G - applied (its unused budget plus its
//     consumed growth not yet applied);
//   - a grant gives g of avail = Max - Used - Σ others' outstanding - own
//     consumed-but-unapplied, and records G = max(QUsed, applied) + g. The
//     client may consume up to QUsed + g. g is QWant near the quota, and
//     more far from it (grantSize: a share of the room below 80% of Max, at
//     most 1 GiB), so a busy writer asks seldom; g never exceeds avail;
//   - a metad runs a volume's grants one transaction at a time, every grant
//     waiting meanwhile in the next one (grantLoop): grants read every hold,
//     so concurrent ones would conflict in the store and retry.
//
// So at any time Used + Σ outstanding <= Max, and a client never grows past
// its grant: the volume's logical bytes never exceed the quota. The slack:
// a grant that expires (its client stopped renewing for grantTTL: crashed,
// partitioned) is no longer counted, so growth that client had consumed and
// lands later (a journal replayed after a restart) can take the volume past
// the quota by at most what it held. The other way, budget granted and not
// used yet is not available to other clients: a write can see ENOSPC while
// the volume is below its quota by up to the sum of live grants (generous
// ones end below 80% of the quota; past it each is what its client asked,
// at most client2's maxGrant). Each answer says how much of the room other
// clients hold (Held), so a client refused for that reason waits for it to
// come back (their renewals hand unused budget back) instead of failing.

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

var (
	grantTTL     = 30 * time.Second
	holdForget   = time.Hour        // an expired grant (and its applied counter) is dropped after this
	quotaRefresh = 5 * time.Second  // how stale a metad's cached quota may be (statAdd)
	storedEvery  = 10 * time.Minute // at most one stored-bytes scan per volume per this
	storedMax    = 8 << 20          // distinct chunks a scan tracks; past it stored = logical

	grantBatch        = 512     // grants of one volume answered by one transaction (grantLoop)
	bigGrantPct int64 = 80      // below this share of the quota, grants are generous (grantSize)
	grantCap    int64 = 1 << 30 // the most a generous grant gives (client2's maxGrant)
)

func quotaKey(prefix, vol string) []byte { return pack(prefix+"-quota", vol) }

// quotaOf reads a quota row: -1 when there is none (no limit), else the
// byte quota, 0 included: an org with no storage left gives its empty
// volume a quota of 0, which refuses all growth (it never means no limit).
func quotaOf(b []byte) int64 {
	if b == nil {
		return -1
	}
	return leInt(b)
}
func (k *keys) qhold(cid string) []byte            { return cat(k.p, pack("qh", cid)) }
func (k *keys) qapplied(cid string) []byte         { return cat(k.p, pack("qa", cid)) }
func (k *keys) qrange(tag string) ([]byte, []byte) { return prefixRange(cat(k.p, pack(tag))) }

// quotaState: one volume's cached quota (statAdd) and stored-bytes scan.
type quotaState struct {
	max     atomic.Int64 // the quota + 1 (0: none, or not read yet): quotaMax, setMax
	at      atomic.Int64 // unix ns of the last read of max
	loading atomic.Bool

	gmu  sync.Mutex
	gq   []*grantReq // OQuota asks waiting (grantLoop)
	grun bool        // a grantLoop is running

	smu      sync.Mutex
	stored   int64
	exact    bool
	storedAt time.Time
	storedHd string // the volume head the scan started at
	paid     int    // the chain layers the scan counted (forkusage.go; 1 for a volume that is no fork)
	scanning bool
	scanDone chan struct{}
}

// quotaMax: the volume's quota as this metad last read it (-1 = none),
// refreshed in the background once older than quotaRefresh. A stale -1 only
// skips applied-growth adds: grants then count that growth as outstanding
// for longer (never less room counted than there is).
func (v *Volume) quotaMax() int64 {
	now := time.Now().UnixNano()
	if now-v.q.at.Load() > int64(quotaRefresh) && v.q.loading.CompareAndSwap(false, true) {
		go func() {
			defer v.q.loading.Store(false)
			r, err := v.srv.kv.Read(func(tx Tx) (any, error) {
				return quotaOf(must(tx.SnapGet(quotaKey(v.srv.cfg.Prefix, v.name)))), nil
			})
			if err == nil {
				v.q.max.Store(r.(int64) + 1)
				v.q.at.Store(now)
			}
		}()
	}
	return v.q.max.Load() - 1
}

// setMax caches the volume's quota as just read or set (-1 = none).
func (q *quotaState) setMax(max int64) {
	q.max.Store(max + 1)
	q.at.Store(time.Now().UnixNano())
}

// addGrow records growth d of client cid (statAdd; batches sum per client).
func (c *txc) addGrow(cid string, d int64) {
	if d <= 0 {
		return
	}
	if c.batch || c.grouped {
		if c.grow == nil {
			c.grow = map[string]int64{}
		}
		c.grow[cid] += d
		return
	}
	if c.v.quotaMax() >= 0 {
		c.tx.Add(c.k.qapplied(cid), d)
	}
}

// takeGrow moves a merged txc's per-client growth into the lead's.
func (c *txc) takeGrow(o *txc) {
	for cid, d := range o.grow {
		if c.grow == nil {
			c.grow = map[string]int64{}
		}
		c.grow[cid] += d
	}
	o.grow = nil
}

func (c *txc) flushGrow() {
	if len(c.grow) > 0 && c.v.quotaMax() >= 0 {
		for cid, d := range c.grow {
			c.tx.Add(c.k.qapplied(cid), d)
		}
	}
	c.grow = nil
}

func encHold(g, exp int64) []byte {
	b := make([]byte, 16)
	binary.LittleEndian.PutUint64(b, uint64(g))
	binary.LittleEndian.PutUint64(b[8:], uint64(exp))
	return b
}

func decHold(b []byte) (g, exp int64) {
	if len(b) != 16 {
		return 0, 0
	}
	return int64(binary.LittleEndian.Uint64(b)), int64(binary.LittleEndian.Uint64(b[8:]))
}

// cidOf: the client id at the end of a ("qh"|"qa", cid) key.
func (k *keys) cidOf(key []byte, tag string) (string, bool) {
	p := cat(k.p, pack(tag))
	if len(key) <= len(p) {
		return "", false
	}
	s, _, err := decodeStr(key[len(p):])
	return s, err == nil
}

// quotaGrant runs OQuota for client cid.
func (v *Volume) quotaGrant(cid string, used, want int64) (*wire2.Resp, int, error) {
	if used < 0 || want < 0 {
		return &wire2.Resp{Errno: wire2.EINVAL, Detail: "quota: negative"}, 0, nil
	}
	// A volume without a quota, and no grant of this client's to clear:
	// answered from a read. Every mount asks every quotaProbe, and as an
	// update each ask was a commit through the volume's write queue (idle
	// mounts' probes alone filled it near 8,000 sessions on one volume).
	//
	// The quota is read here, not in the grant's transaction: its key is
	// outside the volume's keys (another partition of a partitioned store,
	// kv_pg.go partOf), and a transaction across two partitions first
	// fails on the second and retries with both locked. A grant made
	// against a quota changed meanwhile is off by that change for at most
	// its TTL, as every grant already out is.
	rd, err := v.srv.kv.Read(func(tx Tx) (any, error) {
		qF, hF := tx.Get(quotaKey(v.srv.cfg.Prefix, v.name)), tx.Get(v.k.qhold(cid))
		return [2]int64{quotaOf(must(qF)), int64(len(must(hF)))}, nil
	})
	if err != nil {
		return nil, 0, err
	}
	max, held := rd.([2]int64)[0], rd.([2]int64)[1] > 0
	if max < 0 && !held {
		v.q.setMax(-1)
		return &wire2.Resp{Quota: &wire2.Quota{}}, 0, nil
	}
	req := &grantReq{cid: cid, used: used, want: want, max: max, done: make(chan struct{})}
	q := &v.q
	q.gmu.Lock()
	q.gq = append(q.gq, req)
	if !q.grun {
		q.grun = true
		go v.grantLoop()
	}
	q.gmu.Unlock()
	<-req.done
	return req.resp, req.n, req.err
}

// grantReq is one OQuota waiting in its volume's grant queue.
type grantReq struct {
	cid        string
	used, want int64
	max        int64 // the volume's quota, as read for this ask

	resp *wire2.Resp
	n    int
	err  error
	done chan struct{}
}

// grantLoop runs the volume's queued grants, all that wait (up to
// grantBatch) in one transaction, one transaction at a time, until the
// queue is empty. Every grant reads every hold of the volume for real (the
// Σ others' outstanding), so two grants in flight at once conflict in the
// store and one retries: queued here, a metad's grants of a volume never
// meet each other in the store, and a burst of them costs one commit.
// Grants of the volume through another metad still serialize in the store.
func (v *Volume) grantLoop() {
	q := &v.q
	for {
		q.gmu.Lock()
		batch := q.gq
		if len(batch) > grantBatch {
			batch = batch[:grantBatch:grantBatch]
			q.gq = append([]*grantReq(nil), q.gq[grantBatch:]...)
		} else {
			q.gq = nil
		}
		if len(batch) == 0 {
			q.grun = false
			q.gmu.Unlock()
			return
		}
		q.gmu.Unlock()
		v.grantRun(batch)
		for _, r := range batch {
			close(r.done)
		}
	}
}

type grantHold struct {
	g, exp int64
	key    []byte
}

// grantRun answers a batch of grants in one transaction, in their order:
// each sees the holds the ones before it set.
func (v *Volume) grantRun(batch []*grantReq) {
	ttl := grantTTL
	r, _, n, err := v.srv.kv.Update(func(tx Tx) (any, error) {
		out := make([]*wire2.Resp, len(batch))
		now := time.Now().UnixNano()
		max := batch[len(batch)-1].max // the latest read
		if max < 0 {
			for i, r := range batch {
				if must(tx.SnapGet(v.k.qhold(r.cid))) != nil {
					tx.Clear(v.k.qhold(r.cid))
					tx.Clear(v.k.qapplied(r.cid))
				}
				out[i] = &wire2.Resp{Quota: &wire2.Quota{}}
			}
			return out, nil
		}
		// U and the applied counters at one snapshot: a publish that lands
		// meanwhile moves both by the same bytes (no conflict wanted with
		// every write). The holds are read for real: two grants serialize.
		// Each applied counter is read by key: a backend may keep atomic
		// adds as deltas that only a point read folds (kv_pg.go).
		uF := tx.SnapGet(v.k.stat("bytes"))
		hb, he := v.k.qrange("qh")
		holdKVs := mustRange(tx.GetRange(hb, he, 100000))
		asking := map[string]bool{}
		aF := map[string]Future{}
		for _, r := range batch {
			asking[r.cid] = true
			if aF[r.cid] == nil {
				aF[r.cid] = tx.SnapGet(v.k.qapplied(r.cid))
			}
		}
		holds := map[string]*grantHold{}
		for _, p := range holdKVs {
			c, ok := v.k.cidOf(p.Key, "qh")
			if !ok {
				continue
			}
			g, exp := decHold(p.Value)
			holds[c] = &grantHold{g: g, exp: exp, key: p.Key}
			if aF[c] == nil {
				aF[c] = tx.SnapGet(v.k.qapplied(c))
			}
		}
		u := leInt(must(uF))
		applied := map[string]int64{}
		for c, f := range aF {
			applied[c] = leInt(must(f))
		}
		// Σ outstanding of the live holds, and how many there are
		outOf := func(h *grantHold, c string) int64 { return max64(0, h.g-applied[c]) }
		var total int64
		live := 0
		for c, h := range holds {
			if h.exp <= now {
				if now-h.exp > int64(holdForget) && !asking[c] {
					tx.Clear(h.key)
					tx.Clear(v.k.qapplied(c))
					delete(holds, c)
				}
				continue
			}
			total += outOf(h, c)
			live++
		}
		for i, r := range batch {
			h := holds[r.cid]
			others, nOthers := total, live
			if h != nil && h.exp > now {
				others -= outOf(h, r.cid)
				nOthers--
			}
			a := applied[r.cid]
			if h == nil {
				// first grant, or after holdForget: everything this client
				// consumed before is taken as applied
				a = r.used
				applied[r.cid] = a
				tx.Set(v.k.qapplied(r.cid), leBytes(a))
			}
			avail := max - u - others - max64(0, r.used-a)
			g := grantSize(max, avail, r.want, nOthers)
			nh := &grantHold{g: max64(r.used, a) + g, exp: now + int64(ttl), key: v.k.qhold(r.cid)}
			tx.Set(nh.key, encHold(nh.g, nh.exp))
			holds[r.cid] = nh
			total, live = others+outOf(nh, r.cid), nOthers+1
			out[i] = &wire2.Resp{Quota: &wire2.Quota{Max: max, NoRoom: max == 0, Used: u, Grant: r.used + g, TTLMs: ttl.Milliseconds(), Held: max64(0, others)}}
		}
		return out, nil
	})
	for i, req := range batch {
		req.n, req.err = n, err
		if err == nil {
			req.resp = r.([]*wire2.Resp)[i]
		}
	}
	if err == nil && len(batch) > 0 {
		max := batch[len(batch)-1].max
		if max < 0 {
			max = -1
		}
		v.q.setMax(max)
	}
}

// grantSize: the bytes a grant gives, of avail (the room no one else holds).
// Near the quota, what was asked for (want), so the last bytes go to the
// clients that write them. Far from it (the volume, its live grants and
// this one below bigGrantPct of the quota) at least a share of the room
// left below that line, so a writer asks again rarely: the line splits
// between the nOthers live holders, this client and one more to come, and
// a share is at most grantCap. An ask for nothing (an idle client handing
// its budget back) gets nothing.
func grantSize(max, avail, want int64, nOthers int) int64 {
	if want <= 0 || avail <= 0 {
		return 0
	}
	g := min(want, avail)
	if room := max/100*bigGrantPct - (max - avail); room > 0 {
		g = max64(g, min(room/int64(nOthers+2), grantCap))
	}
	return g
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

// SetQuota sets volume vol's byte quota (0 = no room, < 0 = none). The
// volume need not exist.
func SetQuota(kv KV, prefix, vol string, max int64) error {
	_, _, _, err := kv.Update(func(tx Tx) (any, error) {
		if max < 0 {
			tx.Clear(quotaKey(prefix, vol))
		} else {
			tx.Set(quotaKey(prefix, vol), leBytes(max))
		}
		return nil, nil
	})
	return err
}

// Usage is what GET /vol/{vol}/usage answers.
type Usage struct {
	Files       int64  `json:"files"`
	Bytes       int64  `json:"bytes"`
	Stored      int64  `json:"stored"`
	StoredExact bool   `json:"stored_exact"`   // false: stored is the logical bytes (never scanned, too many chunks)
	Fork        bool   `json:"fork,omitempty"` // stored leaves out what it shares with the volume it was forked from
	StoredAt    int64  `json:"stored_at,omitempty"`
	Depth       int    `json:"depth"`         // how many volumes above it in its fork chain
	MaxDepth    int    `json:"max_depth"`     // a volume this deep takes no fork
	Max         *int64 `json:"max,omitempty"` // absent: no quota; 0: no room
	Head        string `json:"head,omitempty"`
	Exists      bool   `json:"exists"`
}

// Usage: a volume's counters and quota (two key reads), and its stored
// bytes as last scanned; a scan starts in the background when the last one
// is older than storedEvery and the volume changed since. wait: run the
// scan now if one is due (tests, tools).
func (s *Server) Usage(vol string, wait bool) (*Usage, error) {
	out := &Usage{}
	k, err := volKeys(s.kv, s.cfg.Prefix, vol, false)
	if err != nil && !errors.Is(err, errNoVolume) {
		return nil, err
	}
	_, err = s.kv.Read(func(tx Tx) (any, error) {
		qF := tx.SnapGet(quotaKey(s.cfg.Prefix, vol))
		if k != nil {
			bF, fF, hF := tx.SnapGet(k.stat("bytes")), tx.SnapGet(k.stat("files")), tx.SnapGet(k.head())
			out.Bytes, out.Files = max(0, leInt(must(bF))), leInt(must(fF)) // >= 0: see xattr.go
			if h := must(hF); h != nil {
				out.Head = stampHex(h)
			}
		}
		if m := quotaOf(must(qF)); m >= 0 {
			out.Max = &m
		}
		return nil, nil
	})
	if err != nil {
		return nil, err
	}
	out.Stored = out.Bytes
	if k == nil {
		return out, nil
	}
	out.Exists = true
	v, _, err := s.volume(vol, false)
	if err != nil {
		return nil, err
	}
	paid := 1
	out.MaxDepth = maxForkDepth - 1
	if v.isFork() {
		out.Fork, out.Depth = true, len(v.chain)-1
		if paid, err = v.paidLayers(); err != nil {
			return nil, err
		}
	}
	q := &v.q
	q.smu.Lock()
	due := !q.scanning && (q.storedHd != out.Head || q.paid != paid) && time.Since(q.storedAt) >= storedEvery
	if q.storedAt.IsZero() && !q.scanning {
		due = true
	}
	if due {
		q.scanning = true
		q.scanDone = make(chan struct{})
		go v.runStoredScan(out.Head, paid)
	}
	done := q.scanDone
	scanning := q.scanning
	q.smu.Unlock()
	if wait && scanning {
		<-done
	}
	q.smu.Lock()
	if !q.storedAt.IsZero() {
		out.Stored, out.StoredExact, out.StoredAt = q.stored, q.exact, q.storedAt.UnixMilli()
		if !q.exact {
			out.Stored = out.Bytes
		}
	}
	q.smu.Unlock()
	return out, nil
}

func (v *Volume) runStoredScan(head string, paid int) {
	stored, exact, err := v.storedScan(paid)
	q := &v.q
	q.smu.Lock()
	defer q.smu.Unlock()
	if err == nil {
		q.stored, q.exact, q.storedAt, q.storedHd, q.paid = stored, exact, time.Now(), head, paid
	} else {
		q.storedAt = time.Now() // retried after storedEvery
	}
	q.scanning = false
	close(q.scanDone)
}

// storedScan: the bytes of the distinct chunks the volume's live files
// name (each chunk's raw size; a chunk shared by several files or versions
// counts once), plus inline file bytes and the inodes' xattrs (names and
// values: rows in the store like any other). Pages of live rows, each in
// its own read: a scan across concurrent writes is an approximation of one
// instant. A volume past storedMax distinct chunks answers exact=false. A
// fork counts the first paid layers of its chain (forkusage.go).
func (v *Volume) storedScan(paid int) (int64, bool, error) {
	if v.isFork() {
		return v.storedFork(paid)
	}
	xb, err := v.storedXattrs()
	if err != nil {
		return 0, false, err
	}
	seen := map[string]struct{}{}
	stored := xb
	b, e := prefixRange(cat(v.k.p, pack("i")))
	for {
		var last []byte
		var n int
		over := false
		_, err := v.srv.kv.Read(func(tx Tx) (any, error) {
			kvs := mustRange(tx.SnapGetRange(b, e, 1000))
			n = len(kvs)
			c := &txc{v: v, k: v.k, tx: tx, req: &wire2.Req{}, ls: []layer{{k: v.k, hb: v.hb}}}
			for _, p := range kvs {
				last = p.Key
				if isTomb(p.Value) {
					continue
				}
				in, err := decInode(p.Value)
				if err != nil || in == nil || in.Type != "f" || in.Size <= 0 {
					continue
				}
				if in.NChunks == 0 {
					stored += int64(len(in.Inline))
					continue
				}
				shas, err := c.listRange(in, 0, in.NChunks)
				if err != nil {
					return nil, err
				}
				for i, sha := range shas {
					if sha == "" {
						continue
					}
					if _, ok := seen[sha]; ok {
						continue
					}
					seen[sha] = struct{}{}
					sz := int64(wire2.ChunkSize)
					if i == in.NChunks-1 {
						sz = in.Size - int64(i)*wire2.ChunkSize
					}
					stored += sz
				}
				if len(seen) > storedMax {
					over = true
					return nil, nil
				}
			}
			return nil, nil
		})
		if err != nil {
			return 0, false, err
		}
		if over {
			return 0, false, nil
		}
		if n < 1000 {
			return stored, true, nil
		}
		b = cat(last, []byte{0x00})
	}
}

// storedXattrs: the bytes of the volume's live xattr rows (storedScan):
// each kX list's names and values, and the legacy per-name rows (name in
// the key, value) of inodes not rewritten since.
func (v *Volume) storedXattrs() (int64, error) {
	var total int64
	for _, tag := range []string{kX.cur, "x"} {
		pre := cat(v.k.p, pack(tag))
		b, e := prefixRange(pre)
		for {
			var last []byte
			var n int
			_, err := v.srv.kv.Read(func(tx Tx) (any, error) {
				kvs := mustRange(tx.SnapGetRange(b, e, 1000))
				n = len(kvs)
				for _, p := range kvs {
					last = p.Key
					if tag == kX.cur {
						if !isTomb(p.Value) {
							total += xattrRowBytes(p.Value)
						}
						continue
					}
					_, rest, err := decodeInt(p.Key[len(pre):])
					if err != nil {
						continue
					}
					if name, _, err := decodeStr(rest); err == nil {
						total += int64(len(name) + len(p.Value))
					}
				}
				return nil, nil
			})
			if err != nil {
				return 0, err
			}
			if n < 1000 {
				break
			}
			b = cat(last, []byte{0x00})
		}
	}
	return total, nil
}

// usageHTTP: GET /vol/{vol}/usage[?wait=1] and PUT /vol/{vol}/quota?max=N,
// from this host only (the file API next to this metad proxies them, with
// its token, for the control plane). This host: loopback, or a source
// address that is the address the request arrived on (metad bound to one
// interface, and the file API dialling it there).
func (s *Server) usageHTTP(mux *http.ServeMux) {
	loop := func(h http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if !fromThisHost(r) {
				http.Error(w, "this host only", 403)
				return
			}
			h(w, r)
		}
	}
	mux.HandleFunc("GET /vol/{vol}/usage", loop(func(w http.ResponseWriter, r *http.Request) {
		vol := r.PathValue("vol")
		if !validVolName(vol) {
			http.Error(w, "bad volume name", 400)
			return
		}
		u, err := s.Usage(vol, r.URL.Query().Get("wait") != "")
		if err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		writeJSON(w, u)
	}))
	// GET /vol/{vol}/changes?from=STAMP&to=STAMP[&max=N]: Changes (changes.go);
	// 409 when the log was trimmed past from, 404 for a volume this store lacks.
	mux.HandleFunc("GET /vol/{vol}/changes", loop(func(w http.ResponseWriter, r *http.Request) {
		vol := r.PathValue("vol")
		from, err1 := parseStamp(r.URL.Query().Get("from"))
		to, err2 := parseStamp(r.URL.Query().Get("to"))
		max, err3 := strconv.Atoi(r.URL.Query().Get("max"))
		if err3 != nil || max <= 0 {
			max, err3 = 200_000, nil
		}
		if !validVolName(vol) || err1 != nil || err2 != nil {
			http.Error(w, "bad volume name or stamp", 400)
			return
		}
		c, err := s.Changes(vol, from, to, max)
		switch {
		case errors.Is(err, errLogTrimmed):
			http.Error(w, "log trimmed past from", 409)
		case errors.Is(err, errNoVolume):
			http.Error(w, "no such volume", 404)
		case err != nil:
			http.Error(w, err.Error(), 503)
		default:
			writeJSON(w, c)
		}
	}))
	mux.HandleFunc("PUT /vol/{vol}/quota", loop(func(w http.ResponseWriter, r *http.Request) {
		vol := r.PathValue("vol")
		// max=N: N bytes (0: no room); max=none: no quota
		max, err := int64(-1), error(nil)
		if s := r.URL.Query().Get("max"); s != "none" {
			max, err = strconv.ParseInt(s, 10, 64)
		}
		if !validVolName(vol) || err != nil || max < -1 {
			http.Error(w, "bad volume name or max", 400)
			return
		}
		if err := SetQuota(s.kv, s.cfg.Prefix, vol, max); err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		s.mu.Lock()
		if v := s.vols[vol]; v != nil {
			v.q.setMax(max)
		}
		s.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]int64{"max": max})
	}))
	// the volume's org: whose block-volume store holds its chunks (volorg.go)
	mux.HandleFunc("PUT /vol/{vol}/org", loop(func(w http.ResponseWriter, r *http.Request) {
		vol, org := r.PathValue("vol"), r.URL.Query().Get("org")
		if !validVolName(vol) || !validOrg(org) {
			http.Error(w, "bad volume name or org", 400)
			return
		}
		if err := s.SetVolOrg(vol, org); err != nil {
			code := 503
			if errors.Is(err, errOrgMismatch) {
				code = 409
			}
			http.Error(w, err.Error(), code)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]string{"org": org})
	}))
	// an org's write budget (orgfair.go): ops/s and burst; ops=0 clears it
	mux.HandleFunc("PUT /org/{org}/write-ops", loop(func(w http.ResponseWriter, r *http.Request) {
		org := r.PathValue("org")
		ops, e1 := strconv.ParseInt(r.URL.Query().Get("ops"), 10, 64)
		burst, e2 := int64(0), error(nil)
		if b := r.URL.Query().Get("burst"); b != "" {
			burst, e2 = strconv.ParseInt(b, 10, 64)
		}
		if !validOrg(org) || e1 != nil || e2 != nil || ops < 0 || burst < 0 {
			http.Error(w, "bad org, ops or burst", 400)
			return
		}
		if err := s.SetOrgWriteOps(org, ops, burst); err != nil {
			http.Error(w, err.Error(), 503)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]int64{"ops": ops, "burst": burst})
	}))
	// every chunk a volume can still read (retain.go Reach), one sha256 hex
	// per line: what the block sweep keeps of the volume's org store
	// (apps/api/src/vol/sweep.ts). An error ends the body without the last
	// line "end", so a reader never takes a cut reach for the whole.
	mux.HandleFunc("POST /vol/{vol}/conversion-fence", loop(s.conversionHTTP))
	mux.HandleFunc("GET /vol/{vol}/conversion-fence", loop(s.conversionHTTP))
	mux.HandleFunc("POST /vol/{vol}/adopt", loop(s.adoptHTTP)) // adopt.go
	mux.HandleFunc("GET /vol/{vol}/reach", loop(func(w http.ResponseWriter, r *http.Request) {
		vol := r.PathValue("vol")
		if !validVolName(vol) {
			http.Error(w, "bad volume name", 400)
			return
		}
		s.serveReach(w, vol)
	}))
}

func fromThisHost(r *http.Request) bool {
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return false
	}
	if a := net.ParseIP(ip); a != nil && a.IsLoopback() {
		return true
	}
	la, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !ok {
		return false
	}
	lip, _, err := net.SplitHostPort(la.String())
	return err == nil && lip == ip
}

// SetStoredEveryForTest: tests only: the least time between stored scans.
func SetStoredEveryForTest(d time.Duration) { storedEvery = d }
