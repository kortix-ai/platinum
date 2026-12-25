package metad

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"runtime/debug"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// conn: one client connection. The reader decodes requests and runs each in
// its own goroutine (one FDB txn), except that a request waits for earlier
// in-flight requests of the same connection that touch the same object
// (see conflictKeys), so dependent pipelined ops keep their order. A writer
// goroutine owns the socket: responses + stream events pulled from the
// volume's tailer.
type conn struct {
	srv   *Server
	nc    net.Conn
	v     *Volume
	hello wire2.Hello
	at    []byte // time-travel readpoint (read-only session)

	mu       sync.Mutex
	resps    []*wire2.RespL
	recalls  []wire2.Recall
	credAcks []wire2.Access // FCredOK frames to write (access.go)
	fatal    string         // the writer sends it as FError and closes
	fatalCd  string         // its ErrorMsg.Code
	rwOnce   sync.Once
	acc      connAccess // the credential's scope (access.go)

	smu      sync.Mutex
	inflight []*flight
	sem      chan struct{}
	renewSem chan struct{}

	// mux (hostd) connection: one recall watcher per guest session
	sessMu sync.Mutex
	sessRW map[string]chan struct{}

	wakeC     chan struct{}
	closed    chan struct{}
	closeOnce sync.Once
	lag       atomic.Int64
	tail      *tailer
	admitted  bool // admitted as a writing mount (admit.go)
}

type ckey struct {
	k    string
	mode byte // 'R' read, 'M' shared mutation (dentry ops in a dir), 'C' compare-and-swap, 'W' exclusive
}

type flight struct {
	sess  string // mux: the guest session; ordering is per session
	keys  []ckey
	done  chan struct{}
	lease uint64 // OBatch: its lease dir (0 = not a batch)
	at    time.Time
}

// mustWait: does a request (sess, keys, lease) arriving now wait for
// in-flight f? Requests of different sessions of a mux (hostd) connection
// never wait for each other: each guest is its own client, and ordering
// across guests would deadlock (one guest's op waits inside metad for a
// recall while the holder guest's flush queues behind it).
//
// Within a session (or a direct connection, where sess is ""):
//   - a lease's batches and its release (OUnlease, lease = its dir) wait
//     only for earlier batches and releases of the SAME lease. They never
//     wait for the session's shared-mode requests: a client queues a local
//     op only after every request it depends on was answered (a shared op
//     the client is still waiting for cannot be a cause of a queued op), and
//     a shared request can be parked in metad for seconds waiting for a
//     recall of ANOTHER client's lease. A holder's recall answer (flush +
//     release) queued behind such a request is what let recalls run into
//     the lease TTL: host A's release waited for A's own request stuck in a
//     recall of host B, whose release waited for B's request stuck in a
//     recall of A. Batches of different leases commute (a batch may only
//     touch its own leased subtree, and leases are disjoint), so a client
//     flushing many leases gets one batch in flight per lease.
//   - a shared-mode mutation waits for earlier shared requests whose keys
//     conflict and, from a client that does not order its own (selfOrdered),
//     for every earlier batch and release (they never wait for recalls, so
//     this is bounded by a commit). A client that sets ReqL.SO sends a
//     mutation only once every lease covering the dirs and inode it names
//     has committed what it queued (client2 shared: it waits for the batch
//     answers, not just their sending), so none of its in-flight batches can
//     be one the mutation depends on: batches of different leases touch
//     disjoint subtrees, the ones it follows are answered already, and an
//     op still queued in the client was never ordered by metad anyway.
//     Waiting for all of them put every create of a host's sandboxes behind
//     the slowest group commit of any of its hundreds of leases.
//   - a client READ (lookup, getattr, readdir, getchunks, getxattrs, statfs)
//     waits only for earlier shared requests whose keys conflict, never for
//     the session's lease batches: a host client keeps a batch of one of its
//     hundreds of leases in flight almost all the time, and a read queued
//     behind all of them waited for the slowest group commit (most of the
//     ~600 ms reads of the 10,000-sandbox run). No read depends on them: the
//     ops a batch carries were applied in dirs the client holds loaded under
//     a readable lease, and it answers reads of those from its cache; a read
//     of its own subtree that it does send here (lease no longer readable,
//     dir not loaded) first waits in the client until that lease has no
//     unacknowledged op (client2 readBarrier).
//
// free: a client read whose sender keeps read-your-writes itself
// (readUnordered) or a mutation whose sender orders it after the leases it
// depends on (selfOrdered); any other request waits for the session's
// in-flight batches.
func mustWait(sess string, keys []ckey, lease uint64, free bool, f *flight) bool {
	if f.sess != sess {
		return false
	}
	switch {
	case lease != 0:
		return f.lease == lease
	case f.lease != 0:
		return !free
	}
	return keysConflict(f.keys, keys)
}

const maxInflight = 512

// maxInflightMux: a hostd connection carries hundreds of guests, some of
// them parked in blocking lock waits.
const maxInflightMux = 16384

func conflictKeys(r *wire2.Req) []ckey {
	ino := func(i uint64, m byte) ckey { return ckey{"i" + strconv.FormatUint(i, 10), m} }
	dir := func(i uint64, m byte) ckey { return ckey{"D" + strconv.FormatUint(i, 10), m} }
	dn := func(p uint64, n string, m byte) ckey { return ckey{"d" + strconv.FormatUint(p, 10) + "/" + n, m} }
	switch r.Op {
	case wire2.OLookup:
		return []ckey{dn(r.Parent, r.Name, 'R')}
	case wire2.OGetChunks:
		if r.Ver != 0 {
			// the list of a version the client was answered: it never
			// changes, so it need not wait for the client's publishes of
			// the file in flight (a reader on a mount whose writers
			// publish waited for each of them)
			return nil
		}
		return []ckey{ino(r.Ino, 'R')}
	case wire2.OGetattr:
		return []ckey{ino(r.Ino, 'R')}
	case wire2.OReaddir:
		return []ckey{dir(r.Ino, 'R')}
	case wire2.OCreate, wire2.OMkdir, wire2.OSymlink, wire2.OMknod:
		ks := []ckey{dir(r.Parent, 'M'), dn(r.Parent, r.Name, 'W')}
		if r.NewIno != 0 {
			ks = append(ks, ino(r.NewIno, 'W'))
		}
		return ks
	case wire2.OLink:
		return []ckey{dir(r.Parent, 'M'), dn(r.Parent, r.Name, 'W'), ino(r.Ino, 'W')}
	case wire2.OUnlink, wire2.ORmdir:
		return []ckey{dir(r.Parent, 'M'), dn(r.Parent, r.Name, 'W')}
	case wire2.ORename:
		return []ckey{dir(r.Parent, 'M'), dn(r.Parent, r.Name, 'W'), dir(r.Parent2, 'M'), dn(r.Parent2, r.Name2, 'W')}
	case wire2.OPublish:
		if r.BaseVer != 0 {
			// compare-and-swaps of one inode on one connection need no
			// order among themselves: requests in flight together are
			// concurrent, any order is linearizable, and a loser learns
			// the winner's version from its answer. (Ordering them made
			// a host's sandboxes on one ref wait for each other's whole
			// round trip.) They still order against writes and reads.
			return []ckey{ino(r.Ino, 'C')}
		}
		return []ckey{ino(r.Ino, 'W')}
	case wire2.OSetattr, wire2.OSetxattr, wire2.ORemovexattr, wire2.OAppend:
		return []ckey{ino(r.Ino, 'W')}
	case wire2.OGetxattrs:
		return []ckey{ino(r.Ino, 'R')}
	case wire2.OLock, wire2.OUnlock:
		// not ordered: one connection carries many local lock owners, and an
		// unlock must be able to overtake another owner's blocked lock
		return nil
	}
	return nil
}

func keysConflict(a, b []ckey) bool {
	for _, x := range a {
		for _, y := range b {
			if x.k == y.k && (x.mode == 'W' || y.mode == 'W' || x.mode != y.mode) {
				return true
			}
		}
	}
	return false
}

func (s *Server) serveConn(nc net.Conn) {
	if tc, ok := nc.(*net.TCPConn); ok {
		tc.SetNoDelay(true)
	}
	c := &conn{srv: s, nc: nc, wakeC: make(chan struct{}, 1), closed: make(chan struct{}),
		sem: make(chan struct{}, maxInflight)}
	ok, err := c.handshake()
	if errors.Is(err, io.EOF) {
		// Closed before a single byte: a reachability probe (the host agent's
		// sharedfsMetadUp dials and hangs up), not a client that failed.
		c.close()
		return
	}
	if err != nil {
		log.Printf("metad conn %s hello_failed: %v", nc.RemoteAddr(), err)
		nc.SetWriteDeadline(time.Now().Add(5 * time.Second))
		em := wire.ErrorMsg{Error: err.Error()}
		if errors.Is(err, errVolumeDropped) {
			em.Code = wire2.CodeVolumeDeleted
		}
		if errors.Is(err, errStoreMismatch) {
			em.Code = wire2.CodeStoreMismatch
			c.srv.stats.storeRefused.Add(1)
		}
		wire.WriteFrame(nc, wire2.FError, em)
		c.close() // releases a writer admission and a subscription taken before the error
		return
	}
	ok.Access = c.accessOK() // arms the session's expiry
	defer c.stopAccess()
	s.conns.Store(nc, c) // its volume's drop finds it (drop.go dropLocalSet)
	if c.hello.Mux {
		c.sem = make(chan struct{}, maxInflightMux)
		c.renewSem = make(chan struct{}, 64)
		s.stats.muxConns.Add(1)
		defer s.stats.muxConns.Add(-1)
	} else {
		c.renewSem = make(chan struct{}, 4)
	}
	s.stats.conns.Add(1)
	defer s.stats.conns.Add(-1)
	go c.writer(ok)
	c.reader()
}

func (c *conn) handshake() (*wire2.HelloOK, error) {
	c.nc.SetReadDeadline(time.Now().Add(30 * time.Second))
	typ, js, _, err := wire.ReadFrameUnverified(c.nc) // not verified yet: hold only what arrives
	if err != nil {
		return nil, err
	}
	c.nc.SetReadDeadline(time.Time{})
	if typ != wire2.FHello {
		return nil, fmt.Errorf("expected hello, got frame %d", typ)
	}
	var ha wire2.HelloAt
	if err := json.Unmarshal(js, &ha); err != nil {
		return nil, err
	}
	c.hello = ha.Hello
	if c.hello.ClientID == "" {
		return nil, errors.New("empty client_id")
	}
	if err := c.checkHello(&c.hello); err != nil {
		return nil, err
	}
	if c.hello.Store != "" && c.hello.Store != c.srv.storeID {
		return nil, fmt.Errorf("%w: the client was served store %s, this metad serves store %s", errStoreMismatch, c.hello.Store, c.srv.storeID)
	}
	// a client resuming from a position has read this volume: it is never
	// created for it (a store without it is not the one the client read)
	v, root, err := c.srv.volumeOpt(c.hello.Volume, c.hello.Create && c.hello.FromStamp == "", c.hello.NoHistory)
	if errors.Is(err, errNoVolume) && c.hello.FromStamp != "" {
		return nil, fmt.Errorf("%w: the client resumes volume %s from %s, this store (%s) has no such volume", errStoreMismatch, c.hello.Volume, c.hello.FromStamp, c.srv.storeID)
	}
	if err != nil {
		return nil, err
	}
	c.v = v
	org, err := c.helloOrg()
	if err != nil {
		return nil, err
	}
	if err := v.setOrg(org); err != nil { // volorg.go
		return nil, err
	}
	if ha.AtSnap != "" {
		if c.at, err = v.snapStamp(ha.AtSnap); err != nil {
			return nil, err
		}
	} else if ha.AtStamp != "" {
		if c.at, err = parseStamp(ha.AtStamp); err != nil {
			return nil, err
		}
	}
	if c.at != nil {
		if !v.mvcc {
			return nil, errors.New("volume predates MVCC: no time travel")
		}
		c.hello.Subscribe = false
		r, err := v.rootAt(c.at)
		if err != nil {
			return nil, err
		}
		org, _ := v.org()
		return &wire2.HelloOK{Head: stampHex(c.at), Root: *r, Org: org, Store: c.srv.storeID}, nil
	}
	if c.hello.Subscribe && !c.hello.Catchup && !c.hello.Mux {
		if err := c.srv.writers.admit(c.hello.Volume, c.hello.ClientID); err != nil {
			return nil, err
		}
		c.admitted = true
	}
	if c.hello.Subscribe {
		c.tail = v.subscribe(c)
	}
	h, err := v.head()
	if err != nil {
		return nil, err
	}
	if err := checkResume(c.hello.FromStamp, h); err != nil {
		return nil, fmt.Errorf("volume %s (store %s): %w", v.name, c.srv.storeID, err)
	}
	org, _ = v.org()
	return &wire2.HelloOK{Head: stampHex(h), Root: *root, BatchMark: true, Org: org, Store: c.srv.storeID, ChunkWait: !c.hello.Mux, LockDeleg: !c.hello.Mux}, nil
}

// errStoreMismatch: a hello refused because this store is not the one the
// client has read (storeid.go).
var errStoreMismatch = errors.New("store mismatch")

// checkResume refuses a resume position above the volume's head: every
// stamp a client holds came from a head or an event of this store at or
// below its head then, and a store's heads only grow (FoundationDB: commit
// versionstamps; Postgres: the group sequence, or the snapshot's xmin in
// xid mode; a store copy writes heads at or above every stamp it copied).
// A head below it is another store, or this one gone back in time.
// Unparseable positions are left to the stream (it starts at the head).
func checkResume(from string, head []byte) error {
	fs, err := parseStamp(from)
	if err != nil || fs == nil {
		return nil
	}
	if compareStamp(fs, head) > 0 {
		return fmt.Errorf("%w: the client has applied the volume up to %s, the store's head is %s: the store is behind what this client read (a wrong, wiped or partly copied store); refusing it", errStoreMismatch, from, stampHex(head))
	}
	return nil
}

func (c *conn) close() {
	c.closeOnce.Do(func() {
		close(c.closed)
		c.nc.Close()
		if c.acc.uncred.Load() {
			c.srv.stats.access.uncredLive.Add(-1)
		}
		if c.admitted {
			c.srv.writers.release(c.hello.Volume, c.hello.ClientID)
		}
		if c.tail != nil {
			c.tail.mu.Lock()
			delete(c.tail.subs, c)
			c.tail.mu.Unlock()
		}
	})
}

// endDeleted ends the session because its volume was deleted (drop.go):
// the writer sends FError with CodeVolumeDeleted (replies not yet written
// are dropped: the client fails those calls) and closes.
func (c *conn) endDeleted() {
	c.mu.Lock()
	if c.fatal == "" {
		c.fatal, c.fatalCd = "volume "+c.hello.Volume+" deleted", wire2.CodeVolumeDeleted
	}
	c.mu.Unlock()
	c.wake()
	time.AfterFunc(5*time.Second, c.close) // or a stuck writer is cut off
}

func (c *conn) wake() {
	select {
	case c.wakeC <- struct{}{}:
	default:
	}
}

func (c *conn) reader() {
	defer c.close()
	defer func() {
		// a frame that makes the decoding below panic ends only this
		// connection: nothing above the reader recovers, and a panic left
		// to the runtime exits metad, every volume's sessions with it
		if p := recover(); p != nil {
			log.Printf("metad PANIC conn %s vol=%s remote=%s (connection closed): %v\n%s", c.hello.ClientID, c.hello.Volume, c.nc.RemoteAddr(), p, debug.Stack())
		}
	}()
	br := bufio.NewReaderSize(c.nc, 256<<10)
	for {
		typ, js, payload, err := wire.ReadFrameUnverified(br)
		if err != nil {
			return
		}
		if h := testHookReaderFrame; h != nil {
			h(js)
		}
		if typ == wire2.FCred {
			if err := c.refresh(js); err != nil {
				log.Printf("metad conn %s vol=%s credential refresh refused: %v", c.hello.ClientID, c.hello.Volume, err)
				c.mu.Lock()
				c.fatal = err.Error()
				c.mu.Unlock()
				c.wake() // the writer sends the error, then closes
				select {
				case <-c.closed:
				case <-time.After(5 * time.Second):
				}
				return
			}
			continue
		}
		if typ != wire2.FReq {
			log.Printf("metad conn %s unexpected frame %d", c.hello.ClientID, typ)
			return
		}
		reqL := &wire2.ReqL{}
		if err := decodeReqL(js, reqL); err != nil {
			log.Printf("metad conn %s bad req: %v", c.hello.ClientID, err)
			return
		}
		req := &reqL.Req
		// From here on conditional deletes use the usual leases and ordering.
		if req.Op == wire2.OUnlinkIf {
			if req.IfDest == "" {
				return
			}
			req.Op = wire2.OUnlink
		}
		cid, ep, sess, upID := c.hello.ClientID, c.hello.Epoch, "", req.ID
		if c.hello.Mux {
			if req.Op == wire2.OSessEnd {
				c.endSession(reqL.SCid, reqL.SEp)
				continue
			}
			if reqL.SCid == "" {
				log.Printf("metad conn %s mux req without session", c.hello.ClientID)
				return
			}
			if errno, why := c.refuseSession(reqL.SCid); errno != 0 { // access.go
				c.mu.Lock()
				c.resps = append(c.resps, &wire2.RespL{Resp: wire2.Resp{ID: upID, Errno: errno, Detail: why}})
				c.mu.Unlock()
				c.wake()
				continue
			}
			cid, ep = reqL.SCid, reqL.SEp
			sess = cid + "\x00" + ep
			req.ID = reqL.SOid // the guest's id is the idempotency key
		}
		if req.DataLen > len(payload) {
			log.Printf("metad conn %s data overrun", c.hello.ClientID)
			return
		}
		if req.Op == wire2.OBatch {
			if !wire2.DecodeBatch(reqL, payload) {
				log.Printf("metad conn %s bad batch payload", c.hello.ClientID)
				return
			}
		} else if req.DataLen > 0 {
			req.Data = payload[:req.DataLen]
		}
		if errno, why := c.refuseOp(req.Op, req.Name2, reqL.LockType); errno != 0 { // the credential's scope (access.go)
			c.mu.Lock()
			c.resps = append(c.resps, &wire2.RespL{Resp: wire2.Resp{ID: upID, Errno: errno, Detail: why}})
			c.mu.Unlock()
			c.wake()
			continue
		}
		if req.Op == wire2.ORenew { // lease fast lane: no window, no ordering (liveness.go), bounded concurrency
			select {
			case c.renewSem <- struct{}{}:
			case <-c.closed:
				return
			}
			go c.fastRenew(reqL, cid, ep, upID)
			continue
		}
		select {
		case c.sem <- struct{}{}:
		case <-c.closed:
			return
		}
		keys := conflictKeys(req)
		var lease uint64
		switch req.Op {
		case wire2.OBatch:
			lease = reqL.Lease
			keys = []ckey{{"L" + strconv.FormatUint(lease, 10), 'W'}}
		case wire2.OUnlease:
			// a release orders after the lease's earlier batches (mustWait)
			lease = reqL.Ino
			keys = []ckey{{"L" + strconv.FormatUint(lease, 10), 'W'}}
		}
		now := time.Now()
		me := &flight{sess: sess, keys: keys, done: make(chan struct{}), lease: lease, at: now}
		var waits []chan struct{}
		c.smu.Lock()
		free := readUnordered(reqL) || (selfOrdered(reqL) && mayOvertake(sess, c.inflight, now))
		if len(keys) > 0 {
			for _, f := range c.inflight {
				if mustWait(sess, keys, lease, free, f) {
					waits = append(waits, f.done)
				}
			}
		}
		c.inflight = append(c.inflight, me)
		c.smu.Unlock()
		go func() {
			for _, w := range waits {
				<-w
			}
			resp := c.v.DoL(cid, ep, c.at, reqL)
			resp.ID = upID
			if (req.Op == wire2.OLease || req.Op == wire2.ORenew) && resp.Errno == 0 {
				if c.hello.Mux {
					c.startSession(cid, ep)
				} else {
					c.rwOnce.Do(func() { go c.recallWatcher(cid, ep, nil, false) })
				}
			}
			c.mu.Lock()
			c.resps = append(c.resps, resp)
			c.mu.Unlock()
			c.wake()
			c.smu.Lock()
			for i, f := range c.inflight {
				if f == me {
					c.inflight = append(c.inflight[:i], c.inflight[i+1:]...)
					break
				}
			}
			c.smu.Unlock()
			close(me.done)
			<-c.sem
		}()
	}
}

// testHookReaderFrame: tests only (runs on each frame the reader takes).
var testHookReaderFrame func(js []byte)

const writeTimeout = 60 * time.Second

// evSlice: event bytes written per round before pending replies get a turn.
const evSlice = 1 << 20

func (c *conn) writer(ok *wire2.HelloOK) {
	defer c.close()
	bw := bufio.NewWriterSize(c.nc, 256<<10)
	flush := func() error {
		c.nc.SetWriteDeadline(time.Now().Add(writeTimeout))
		return bw.Flush()
	}
	if err := wire.WriteFrame(bw, wire2.FHelloOK, ok); err != nil {
		return
	}
	var cursor []byte
	resync := false
	if c.hello.Subscribe {
		cursor, _ = parseStamp(ok.Head)
		if c.hello.FromStamp != "" {
			if fs, err := parseStamp(c.hello.FromStamp); err == nil {
				if hb, _ := parseStamp(ok.Head); compareStamp(fs, hb) <= 0 {
					cursor = fs
					// the log before the trim floor is gone: the client
					// cannot replay from there and must resync (unless it
					// is at the head: it missed nothing)
					if fl := c.v.logFloor(); fl != nil && logTrimmedPast(fs, hb, fl) {
						cursor, resync = hb, true
					}
				}
			}
		}
	}
	if resync {
		c.srv.stats.resyncs.Add(1)
		if err := wire.WriteFrame(bw, wire2.FResync, wire2.Resync{Head: stampHex(cursor)}); err != nil {
			return
		}
	}
	if flush() != nil {
		return
	}
	subQ := c.srv.cfg.SubQueue
	// Replies (and recalls) are written before events and between event
	// slices of at most evSlice bytes: a reply never queues behind a burst
	// of the volume's events on this socket (with 100 sandboxes per host
	// client the event backlog of one round could hold every reply for
	// hundreds of ms). Order between a reply and the events is free: a reply
	// newer than the stream is handled by the client's proof rule
	// (client2/proof.go), as when the tailer lags the commit.
	writeResps := func() error {
		c.mu.Lock()
		rs, rcs, acks, fatal, fcode := c.resps, c.recalls, c.credAcks, c.fatal, c.fatalCd
		c.resps, c.recalls, c.credAcks = nil, nil, nil
		c.mu.Unlock()
		if fatal != "" {
			wire.WriteFrame(bw, wire2.FError, wire.ErrorMsg{Error: fatal, Code: fcode})
			flush()
			return errors.New(fatal)
		}
		if err := writeCredAcks(bw, acks); err != nil {
			return err
		}
		for _, rc := range rcs {
			if err := wire.WriteFrame(bw, wire2.FRecall, rc); err != nil {
				return err
			}
		}
		for _, r := range rs {
			r.DataLen = len(r.Data)
			var err error
			if len(r.Data) > 0 {
				err = wire.WriteFrame(bw, wire2.FResp, r, r.Data)
			} else {
				err = wire.WriteFrame(bw, wire2.FResp, r)
			}
			if err != nil {
				return err
			}
		}
		return nil
	}
	for {
		if writeResps() != nil {
			return
		}
		budget := evSlice
		more := false
		for c.hello.Subscribe {
			frame, after, lag, direct := c.tail.readFrom(cursor)
			if direct {
				evs, next, _, err := readLog(c.srv.kv, c.v.k, cursor, tailBatch)
				if errors.Is(err, errLogTrimmed) {
					h, herr := c.v.head()
					if herr != nil {
						log.Printf("metad sub %s catch-up: %v", c.hello.ClientID, herr)
						return
					}
					c.srv.stats.resyncs.Add(1)
					log.Printf("metad vol=%s resync sub=%s: log trimmed past its position", c.v.name, c.hello.ClientID)
					if err := wire.WriteFrame(bw, wire2.FResync, wire2.Resync{Head: stampHex(h)}); err != nil {
						return
					}
					cursor = h
					continue
				}
				if err != nil {
					log.Printf("metad sub %s catch-up: %v", c.hello.ClientID, err)
					return
				}
				if len(evs) > 0 {
					c.nc.SetWriteDeadline(time.Now().Add(writeTimeout))
					if _, err := bw.Write(encodeEvents(evs, next)); err != nil {
						return
					}
					budget -= 64 << 10
				}
				if compareStamp(next, cursor) == 0 {
					break
				}
				cursor = next
				if budget <= 0 {
					more = true
					break
				}
				continue
			}
			c.lag.Store(lag)
			if lag > subQ && !c.hello.Catchup {
				h := c.tail.head()
				c.srv.stats.resyncs.Add(1)
				log.Printf("metad vol=%s resync sub=%s lag=%d", c.v.name, c.hello.ClientID, lag)
				if err := wire.WriteFrame(bw, wire2.FResync, wire2.Resync{Head: stampHex(h)}); err != nil {
					return
				}
				cursor = h
				continue
			}
			if frame == nil {
				break
			}
			c.nc.SetWriteDeadline(time.Now().Add(writeTimeout))
			if _, err := bw.Write(frame); err != nil {
				return
			}
			cursor = after
			budget -= len(frame)
			if budget <= 0 {
				more = true
				break
			}
		}
		if writeResps() != nil {
			return
		}
		if flush() != nil {
			return
		}
		if more {
			continue
		}
		select {
		case <-c.wakeC:
		case <-c.closed:
			return
		}
	}
}

func compareStamp(a, b []byte) int {
	switch {
	case stampLess(a, b):
		return -1
	case stampLess(b, a):
		return 1
	}
	return 0
}

// startSession starts the recall watcher of a mux session (once).
func (c *conn) startSession(cid, ep string) {
	k := cid + "\x00" + ep
	c.sessMu.Lock()
	defer c.sessMu.Unlock()
	if c.sessRW == nil {
		c.sessRW = map[string]chan struct{}{}
	}
	if _, ok := c.sessRW[k]; ok {
		return
	}
	stop := make(chan struct{})
	c.sessRW[k] = stop
	go c.recallWatcher(cid, ep, stop, true)
}

func (c *conn) endSession(cid, ep string) {
	k := cid + "\x00" + ep
	c.sessMu.Lock()
	if stop, ok := c.sessRW[k]; ok {
		close(stop)
		delete(c.sessRW, k)
	}
	c.sessMu.Unlock()
}

// readUnordered: a client read that need not wait for the session's lease
// batches: the sender says it orders its own reads (ReqL.RB, client2
// readBarrier). A read from an older client, which relied on metad's
// ordering for read-your-writes during a lease release, is ordered as before.
func readUnordered(r *wire2.ReqL) bool { return r.RB && isClientRead(r.Op) }

// soOvertakeAge, soOvertakeMax: a self-ordered mutation overtakes its
// session's lease batches only while the oldest of them in flight is younger
// than soOvertakeAge and fewer than soOvertakeMax are in flight; otherwise
// it waits for them as an older client's does. Overtaking is what makes a
// shared create fast, but unbounded it starved the batches it skipped: at
// 8 ms to the database, batch p99 rose from 3.6-9.5 s to ~11.7 s and
// clients' pip and venv runs timed out. Only ever more ordering than
// required, so correctness is that of selfOrdered.
var (
	soOvertakeAge = time.Duration(envInt("SFS_SO_OVERTAKE_MS", 1000)) * time.Millisecond
	soOvertakeMax = envInt("SFS_SO_OVERTAKE_BATCHES", 32)
)

// mayOvertake: may a self-ordered mutation of sess arriving at now skip the
// session's in-flight batches in fs? (c.smu held)
func mayOvertake(sess string, fs []*flight, now time.Time) bool {
	n := 0
	for _, f := range fs {
		if f.sess != sess || f.lease == 0 {
			continue
		}
		if n++; n >= soOvertakeMax || now.Sub(f.at) >= soOvertakeAge {
			return false
		}
	}
	return true
}

// selfOrdered: a shared-mode mutation that need not wait for the session's
// lease batches: the sender says it sends one only after the leases it
// depends on committed (ReqL.SO, client2 shared). A mutation from an older
// client is ordered as before.
func selfOrdered(r *wire2.ReqL) bool { return r.SO && isMutation(r.Op) }
