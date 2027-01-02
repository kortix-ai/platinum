package client2

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	mrand "math/rand"
	"net"
	"sort"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// conn is the single pipelined metad connection: requests (matched by ID,
// resent with the same ID after a reconnect so metad's idempotency table
// dedups them), responses and the event stream.
type conn struct {
	c *Client

	wmu     sync.Mutex
	nc      net.Conn
	bw      *bufio.Writer
	gen     int
	up      bool
	upSince time.Time

	pmu      sync.Mutex
	inflight map[uint64]*call
	nextID   atomic.Uint64

	needConn chan struct{}
	ai       atomic.Int64 // index into the metad list
	cur      string       // metad of the live connection
	curIdx   int          // its index in the metad list (wmu)
	stamp    atomic.Value // string: last applied versionstamp (resume point)
	hello    wire2.HelloOK
	lastRecv atomic.Int64 // unix ns of the last frame read (health.go)
	pingOut  atomic.Int64 // unix ns the last ping was written to the socket (health.go)
	// batchMark: the server marks lease-batch events (HelloOK.BatchMark)
	batchMark atomic.Bool
	// chunkWait: lease batches may name chunks still being PUT
	// (HelloOK.ChunkWait, wire2 ReqL.Needs)
	chunkWait atomic.Bool
	// lockDeleg: metad recalls a lease before another client's lock under
	// it (HelloOK.LockDeleg): locks may be served under leases (dlocks.go)
	lockDeleg atomic.Bool
	tails     atomic.Bool // metad takes appended bytes in a merge publish (HelloOK.Tails)
	credSent  string      // the credential the live connection was given (wmu)
	// storeID: the store the first connection was served (HelloOK.Store),
	// sent on every later hello (dial only). refused: the last hello was
	// refused as another store's (refusedStore).
	storeID    string
	refused    atomic.Bool
	refusedAt  time.Time // last loud log of a refusal, and its reason (dial only)
	refusedWhy string
}

type call struct {
	req   wire2.ReqL // plain requests leave the L fields empty (same JSON as Req)
	pl    []byte     // frame payload (Req.Data, or a batch's concatenated data)
	done  chan struct{}
	resp  *wire2.RespL
	sent  time.Time
	again atomic.Bool // resent on a later connection
	late  atomic.Bool // sent with an earlier deadline than the caller's: writeReq
}

var (
	errTimeout = errors.New("metad request timeout")
	errClosed  = errors.New("client closed")
	// errStoreRefused: metad serves another store than the one this client
	// read, or one behind it (wire2.CodeStoreMismatch); calls fail with EIO
	// until a metad serves the right one again
	errStoreRefused = errors.New("metad serves another store, or one behind what this client read")
)

func newConn(c *Client) *conn {
	k := &conn{c: c, inflight: map[uint64]*call{}, needConn: make(chan struct{}, 1)}
	k.stamp.Store("")
	k.ai.Store(int64(wire.StartIndex(c.cfg.ID, len(wire.Addrs(c.cfg.Metad)))))
	k.nextID.Store(uint64(time.Now().UnixNano()) & 0xffffffffff)
	return k
}

func (k *conn) connected() bool {
	k.wmu.Lock()
	defer k.wmu.Unlock()
	return k.up
}

func (k *conn) dial() error {
	cfg := &k.c.cfg
	addrs := wire.Addrs(cfg.Metad) // comma list = failover set
	idx := int(k.ai.Load() % int64(len(addrs)))
	addr := addrs[idx]
	nc, err := wire.Dial(addr, 5*time.Second, cfg.TLS)
	if err != nil {
		k.ai.Add(1)
		return err
	}
	from := k.stamp.Load().(string)
	h := wire2.Hello{Volume: cfg.Vol, Org: cfg.Org, ClientID: cfg.ID, Epoch: k.c.epoch, Create: true, Subscribe: true, FromStamp: from, Store: k.storeID}
	h.Interest, h.InterestDirs = k.c.interestSnapshot()
	h.Cred = k.c.cred()
	// the hello goes out in one write before the connection's buffers are
	// made: making them (2 MiB) takes a new process most of a millisecond,
	// spent now while metad answers
	if err := wire.WriteFrame(nc, wire2.FHello, h); err != nil {
		nc.Close()
		return err
	}
	bw := bufio.NewWriterSize(nc, 1<<20)
	br := bufio.NewReaderSize(nc, 1<<20)
	nc.SetReadDeadline(time.Now().Add(10 * time.Second))
	typ, js, _, err := wire.ReadFrame(br)
	nc.SetReadDeadline(time.Time{})
	if err != nil {
		nc.Close()
		return err
	}
	switch typ {
	case wire2.FHelloOK:
	case wire2.FError:
		var em wire.ErrorMsg
		json.Unmarshal(js, &em)
		nc.Close()
		if em.Code == wire2.CodeVolumeDeleted {
			k.c.setGone(em.Error)
			return fmt.Errorf("metad: %s: %w", em.Error, errGone)
		}
		if em.Code == wire2.CodeStoreMismatch {
			return k.refusedStore(addr, em.Error)
		}
		return fmt.Errorf("metad: %s", em.Error)
	default:
		nc.Close()
		return fmt.Errorf("metad: unexpected frame %d before HelloOK", typ)
	}
	var ok wire2.HelloOK
	if err := json.Unmarshal(js, &ok); err != nil {
		nc.Close()
		return err
	}
	// (no head check here: a host daemon's head may trail what this client
	// applied from metad directly; metad itself checks Hello.FromStamp)
	if ok.Store != "" && k.storeID != "" && ok.Store != k.storeID {
		nc.Close()
		return k.refusedStore(addr, fmt.Sprintf("store %s, this client was served store %s", ok.Store, k.storeID))
	}
	if ok.Store != "" && k.storeID == "" {
		k.storeID = ok.Store // set once: a redial must not rewrite it while readers hold it
	}
	if k.refused.Swap(false) {
		k.c.logf("metad=%s serves the store this client read again (store %s, head %s): resuming", addr, ok.Store, ok.Head)
	}
	if from == "" {
		k.stamp.Store(ok.Head)
	}
	if k.c.cfg.Org == "" && ok.Org != "" {
		k.c.st.setOrg(ok.Org) // the volume's recorded org (metad volorg.go)
	}

	k.c.smu.Lock()
	k.c.helloHead = max(k.c.helloHead, ok.Head)
	k.c.smu.Unlock()

	k.wmu.Lock()
	k.hello = ok
	k.credSent = h.Cred
	k.batchMark.Store(ok.BatchMark)
	k.chunkWait.Store(ok.ChunkWait && !k.c.noChunkWait.Load())
	k.lockDeleg.Store(ok.LockDeleg)
	k.tails.Store(ok.Tails)
	k.nc, k.bw = nc, bw
	k.gen++
	gen := k.gen
	k.up = true
	k.upSince = time.Now()
	k.curIdx = idx
	k.pmu.Lock()
	var re []*call
	for _, cl := range k.inflight {
		re = append(re, cl)
	}
	k.pmu.Unlock()
	sort.Slice(re, func(i, j int) bool { return re[i].req.ID < re[j].req.ID })
	var werr error
	for _, cl := range re {
		cl.again.Store(cl.req.First.At() != "") // else it has waited for a connection till now
		if werr = k.writeReq(cl); werr != nil {
			break
		}
	}
	if werr == nil {
		werr = bw.Flush()
	}
	k.wmu.Unlock()
	if werr != nil {
		k.broken(gen, werr)
		return werr
	}
	k.cur = addr
	k.c.st.follow(idx, len(addrs)) // chunk requests go where the ops connection is
	k.c.logf("connected metad=%s vol=%s from=%q head=%s resent=%d epoch=%s", addr, cfg.Vol, from, ok.Head, len(re), k.c.epoch)
	if ok.Access != nil {
		k.c.credApplied(*ok.Access)
	}
	go k.reader(br, gen)
	return nil
}

// refusedStore: a metad's store is not the one this client read. Nothing
// of it is adopted (no head, root or event); the client keeps its own
// state and keeps reconnecting, and calls with a deadline fail with EIO at
// once meanwhile (doLD1).
func (k *conn) refusedStore(addr, why string) error {
	first := !k.refused.Swap(true)
	if first || why != k.refusedWhy || time.Since(k.refusedAt) >= 30*time.Second {
		k.refusedAt, k.refusedWhy = time.Now(), why
		k.c.logf("REFUSED STORE: metad=%s vol=%s: %s. Not adopting it: every call fails with EIO until a metad serves the store this client read (check the metads' store: DSN, cluster file, migration)", addr, k.c.cfg.Vol, why)
	}
	k.c.stats.storeRefused.Add(1)
	k.ai.Add(1) // another metad of the set may serve the right one
	return fmt.Errorf("metad %s: %s: %w", addr, why, errStoreRefused)
}

// heldMargin: clocks of two hosts differ by less.
const heldMargin = time.Second

// writeReq sends cl, and says so if it, or an earlier copy of it, has been sent
// before. wmu held.
//
// A metad that does not check the lock a publish names (HelloOK.Held) would put
// bytes written under a lock that is gone over another client's. But it does
// nothing after a request's deadline, unless it did it before. So the deadline is
// the end of that lock: past it, the publish is refused here as metad does it
// now (refusedHere).
func (k *conn) writeReq(cl *call) error {
	req := &cl.req
	late := req.HeldVer != 0 && !k.hello.Held && (req.Dl == 0 || req.HeldTill < req.Dl)
	cl.late.Store(late)
	at := req.First.At()
	if at == "" {
		req.First.Note(k.c.knownHead())
	}
	if at != "" || late {
		cp := cl.req
		cp.Since = at
		if late {
			cp.Dl = max(cp.HeldTill, 1)
		}
		req = &cp
	}
	if len(cl.pl) > 0 {
		return wire.WriteFrame(k.bw, wire2.FReq, req, cl.pl)
	}
	return wire.WriteFrame(k.bw, wire2.FReq, req)
}

func (k *conn) broken(gen int, err error) {
	k.wmu.Lock()
	if gen == k.gen && k.nc != nil {
		k.c.logf("metad connection lost: %v", err)
		k.nc.Close()
		k.nc, k.bw = nil, nil
		k.up = false
		k.ai.Add(1) // try the next metad first
		select {
		case k.needConn <- struct{}{}:
		default:
		}
	}
	k.wmu.Unlock()
}

func (k *conn) loop(stop chan struct{}) {
	for {
		select {
		case <-stop:
			return
		case <-k.needConn:
		}
		back := 50 * time.Millisecond
		for {
			if k.c.isGone() {
				return // deleted: nothing to reconnect to (gone.go)
			}
			k.c.stats.reconnects.Add(1)
			if err := k.dial(); err == nil {
				break
			} else if errors.Is(err, errGone) {
				return
			} else {
				k.c.logf("reconnect: %v (retry in %v)", err, back)
			}
			select {
			case <-stop:
				return
			case <-time.After(back):
			}
			if back < 2*time.Second {
				back *= 2
			}
		}
	}
}

func (k *conn) reader(br *bufio.Reader, gen int) {
	for {
		typ, js, pl, err := wire.ReadFrame(br)
		if err != nil {
			k.broken(gen, err)
			return
		}
		k.lastRecv.Store(time.Now().UnixNano())
		switch typ {
		case wire2.FResp:
			var r wire2.RespL
			if err := json.Unmarshal(js, &r); err != nil {
				k.c.logf("bad resp: %v", err)
				continue
			}
			if r.DataLen > 0 && r.DataLen <= len(pl) {
				r.Data = append([]byte(nil), pl[:r.DataLen]...)
			}
			k.pmu.Lock()
			cl := k.inflight[r.ID]
			if cl != nil && (cl.req.Op == wire2.OPublish || cl.req.Op == wire2.OAppend) && k.c.testDropPublish.Load() {
				k.c.testDropPublish.Store(false) // tests: committed, but the ack is lost
				cl = nil
			} else {
				delete(k.inflight, r.ID)
			}
			k.pmu.Unlock()
			if cl != nil {
				cl.resp = &r
				k.c.stats.rtt.add(time.Since(cl.sent))
				close(cl.done)
			}
		case wire2.FEvents:
			// decoded on the decoder goroutine (in order), so a reply behind
			// a large event frame is not delayed by its decoding; the evGen
			// bump happens here, before any later reply is handled (a read
			// whose reply follows these events must not be cached)
			k.c.evGen.Add(1)
			k.c.queueFrame(rawFrame{typ: typ, js: js, recv: time.Now().UnixNano(), wall: WallNow()})
		case wire2.FRecall:
			var rc wire2.Recall
			if json.Unmarshal(js, &rc) == nil {
				go k.c.onRecall(rc)
			}
		case wire2.FResync:
			k.c.evGen.Add(1)
			k.c.queueFrame(rawFrame{typ: typ, js: js, recv: time.Now().UnixNano()}) // in order with the event frames
		case wire2.FError:
			var em wire.ErrorMsg
			json.Unmarshal(js, &em)
			if em.Code == wire2.CodeVolumeDeleted {
				k.c.setGone(em.Error)
			}
			k.broken(gen, fmt.Errorf("metad error: %s", em.Error))
			return
		case wire2.FCredOK:
			var a wire2.Access
			if json.Unmarshal(js, &a) == nil {
				k.c.credApplied(a)
			}
		case wire2.FHelloOK:
		default:
			k.c.logf("unknown frame %d", typ)
		}
	}
}

// rawFrame: an event or resync frame as read off the socket.
type rawFrame struct {
	typ        byte
	js         []byte
	recv, wall int64 // local and reference-clock receive time
}

// decoder decodes event and resync frames in arrival order (one goroutine
// per client, across reconnects: a connection's reader has queued all its
// frames before the next connection is dialed) and hands them to the
// applier.
func (c *Client) decoder() {
	for {
		c.fqmu.Lock()
		for len(c.fq) == 0 && !c.closed() {
			c.fqcond.Wait()
		}
		q := c.fq
		c.fq = nil
		if len(q) > 0 {
			// the applier's lag clock (fresh()) starts at the oldest frame's
			// receipt before these frames leave the raw queue's clock
			c.pendSince.CompareAndSwap(0, q[0].recv)
		}
		c.rawSince.Store(0)
		c.fqmu.Unlock()
		if c.closed() {
			return
		}
		for _, f := range q {
			c.decodeFrame(f)
		}
	}
}

// queueFrame: the reader hands a raw event/resync frame to the decoder.
func (c *Client) queueFrame(f rawFrame) {
	c.fqmu.Lock()
	c.fq = append(c.fq, f)
	c.rawSince.CompareAndSwap(0, f.recv)
	c.fqcond.Signal()
	c.fqmu.Unlock()
}

func (c *Client) decodeFrame(f rawFrame) {
	switch f.typ {
	case wire2.FEvents:
		var es wire2.Events
		if err := json.Unmarshal(f.js, &es); err != nil {
			c.logf("bad events: %v", err)
			return
		}
		if c.testRecv.held(es) {
			return
		}
		if h := c.cfg.OnEvents; h != nil {
			h(es.Events, f.wall)
		}
		c.pushEventsAt(es, f.recv)
	case wire2.FResync:
		var r wire2.Resync
		json.Unmarshal(f.js, &r)
		c.pushResync(r.Head)
	}
}

// do sends one request and waits for its response. Transport problems are
// retried transparently (same ID); only a timeout surfaces as EIO.
func (k *conn) do(req wire2.Req) (*wire2.Resp, error) {
	r, err := k.doL(wire2.ReqL{Req: req})
	if err != nil {
		return nil, err
	}
	return &r.Resp, nil
}

func (k *conn) doL(req wire2.ReqL) (*wire2.RespL, error) {
	return k.doLD(req, time.Now().Add(k.c.cfg.ReqTimeout))
}

// doLD: doL with an explicit deadline (zero = none: the request is resent
// on every reconnect until it is answered, e.g. a lease batch). A preset
// req.ID is kept (journaled batches).
func (k *conn) doLD(req wire2.ReqL, deadline time.Time) (*wire2.RespL, error) {
	defer track("c:rpc:" + req.Op).done()
	if req.ID == 0 {
		req.ID = k.nextID.Add(1)
	}
	if req.First == nil {
		req.First = new(wire2.Sent)
	}
	for try := 0; ; try++ {
		r, err := k.doLD1(req, deadline)
		if err != nil || r == nil || r.Errno != wire2.EUNKNOWN {
			if r != nil && try > 0 {
				r.Resent = true
			}
			return r, err
		}
		// the store could not say whether it committed: the same id again, inside the deadline; metad's
		// idempotency record (or a fresh read) answers what happened
		k.c.stats.unknownRetries.Add(1)
		wait := time.Duration(min(50*(try+1), 1000)) * time.Millisecond
		if !deadline.IsZero() && time.Until(deadline) < wait {
			k.c.logf("%s id=%d: outcome still unknown at the deadline (%s)", req.Op, req.ID, r.Detail)
			k.c.abandon(&req.Req)
			return nil, errTimeout
		}
		time.Sleep(wait)
	}
}

// doLD1: one send (and transport-level resends across reconnects) and wait.
func (k *conn) doLD1(req wire2.ReqL, deadline time.Time) (*wire2.RespL, error) {
	if k.c.isGone() {
		return nil, errGone
	}
	if !deadline.IsZero() && k.refused.Load() && !k.connected() {
		return nil, errStoreRefused
	}
	if req.WallNs == 0 {
		req.WallNs = WallNow()
	}
	req.RB = true // this client orders its own reads (readBarrier)
	if _, ordered := k.c.metadOrdered.Load(req.ID); !ordered {
		req.SO = true // and its shared mutations after the leases they follow (shared)
	}
	if !deadline.IsZero() && req.Op != wire2.OBatch {
		// metad will not commit it after we answer ETIMEDOUT (lease
		// batches are idempotent and resent until answered: no deadline)
		req.Dl = deadline.UnixNano()
	}
	var pl []byte
	if req.Op == wire2.OBatch {
		pl = wire2.EncodeBatch(&req)
	} else {
		req.DataLen = len(req.Data)
		pl = req.Data
	}
	cl := &call{req: req, pl: pl, done: make(chan struct{}), sent: time.Now()}
	if h := k.c.cfg.OnOp; h != nil {
		inv := time.Now().UnixNano()
		defer func() {
			var cmp int64
			var resp *wire2.RespL
			select {
			case <-cl.done:
				cmp, resp = time.Now().UnixNano(), cl.resp
			default:
			}
			h(&cl.req, cl.pl, resp, inv, cmp)
		}()
	}
	k.pmu.Lock()
	k.inflight[req.ID] = cl
	k.pmu.Unlock()
	k.wmu.Lock()
	if k.bw != nil {
		gen := k.gen
		err := k.writeReq(cl)
		if err == nil {
			err = k.bw.Flush()
		}
		if err != nil {
			k.wmu.Unlock()
			k.broken(gen, err)
		} else {
			k.wmu.Unlock()
			if req.Op == wire2.OPing {
				k.pingOut.Store(time.Now().UnixNano())
			}
		}
	} else {
		k.wmu.Unlock()
	}
	var tc <-chan time.Time
	if !deadline.IsZero() {
		t := time.NewTimer(time.Until(deadline))
		defer t.Stop()
		tc = t.C
	}
	select {
	case <-cl.done:
		if cl.again.Load() && cl.resp != nil {
			cl.resp.Resent = true
		}
		if cl.late.Load() && cl.resp != nil && cl.resp.Errno == wire2.ETIMEDOUT {
			cl.resp.Errno, cl.resp.Detail = wire2.ENOLCK, "this mount may not have the lock any more, and metad does not check it"
		}
		if cl.resp != nil && cl.resp.Errno == 0 && cl.resp.Stamp != "" {
			k.c.noteAcked(cl.resp.Stamp)
		}
		return cl.resp, nil
	case <-tc:
		// a late reply is dropped (no inflight entry); the op itself is
		// idempotent under its id and its effect, if any, arrives as an
		// event (Client.abandon makes sure the kernel hears of it)
		k.pmu.Lock()
		delete(k.inflight, req.ID)
		k.pmu.Unlock()
		k.c.abandon(&req.Req)
		return nil, errTimeout
	case <-k.c.stop:
		k.pmu.Lock()
		delete(k.inflight, req.ID)
		k.pmu.Unlock()
		return nil, errClosed
	case <-k.c.gone.ch:
		k.pmu.Lock()
		delete(k.inflight, req.ID)
		k.pmu.Unlock()
		return nil, errGone
	}
}

// callL is doL + errno mapping (lease / batch ops).
func (c *Client) callL(req wire2.ReqL) (*wire2.RespL, syscall.Errno) {
	return c.callLD(req, c.deadline())
}

func (c *Client) callLD(req wire2.ReqL, deadline time.Time) (*wire2.RespL, syscall.Errno) {
	if c.testCallL != nil {
		return c.testCallL(req, func(q wire2.ReqL) (*wire2.RespL, syscall.Errno) { return c.callLNow(q, deadline) })
	}
	return c.callLNow(req, deadline)
}

func (c *Client) callLNow(req wire2.ReqL, deadline time.Time) (*wire2.RespL, syscall.Errno) {
	c.stats.reqs.Add(1)
	r, err := c.k.doLD(req, deadline)
	if err != nil {
		c.logf("%s ls=%d: %v", req.Op, req.Lease, err)
		return nil, reqErrno(err)
	}
	if r.Errno != 0 {
		return r, localErrno(r.Errno)
	}
	return r, 0
}

// call is do + errno mapping. EBUSY (metad gave up waiting for another
// client's lease to be released) is retried rather than surfaced.
func (c *Client) call(req wire2.Req) (*wire2.Resp, syscall.Errno) {
	if c.testCall != nil {
		return c.testCall(&req, func() (*wire2.Resp, syscall.Errno) { return c.callNow(req) })
	}
	return c.callNow(req)
}

// lateWait: a request goes out again after so long when it got the answer of an
// earlier copy, and after twice as long each time it does so again: the service's
// clock may be ahead, and then the answer is its own.
const lateWait = 20 * time.Millisecond

func (c *Client) callNow(req wire2.Req) (*wire2.Resp, syscall.Errno) {
	deadline := c.deadline()
	// one id for every retry: an EBUSY shed did nothing THIS time, but an
	// earlier copy of the request (resent after EUNKNOWN or a reconnect)
	// may have committed; under the same id metad's idempotency record
	// answers, under a fresh one the op would run again
	if req.ID == 0 {
		req.ID = c.k.nextID.Add(1)
	}
	if req.First == nil {
		req.First = new(wire2.Sent)
	}
	resent, late := req.First.At() != "", lateWait
	for try := 0; ; try++ {
		r, errno := c.call1(req, deadline)
		if r != nil {
			resent = resent || r.Resent
			r.Resent = resent // an earlier copy of it was
		}
		if errno == syscall.ENOLCK && req.HeldVer != 0 && r.Inode == nil {
			return c.refusedHere(r, req.Ino, deadline)
		}
		if errno == syscall.EBUSY && resent && (try >= 4 && (r == nil || r.RetryMs == 0) || time.Now().After(deadline)) {
			// shed again, but an earlier copy of this id may have committed:
			// the outcome is unknown, not "nothing done"
			c.logf("%s p=%d n=%q id=%d: shed after a resend: outcome unknown", req.Op, req.Parent, req.Name, req.ID)
			c.abandon(&req)
			return nil, syscall.ETIMEDOUT
		}
		if errno == syscall.ETIMEDOUT && r != nil && resent && time.Until(deadline) > late {
			// Not our time is up but that of an earlier copy under this id,
			// which the service came to only now. It did nothing with that
			// one, and its answer took the place of ours.
			time.Sleep(late)
			late = min(2*late, time.Second)
			continue
		}
		if errno != syscall.EBUSY || time.Now().After(deadline) {
			return r, errno
		}
		if r != nil && r.RetryMs > 0 {
			// shed by admission (nothing done) with a hint: wait about
			// that long, jittered so the shed requests do not come back
			// together, and resend until the deadline
			c.stats.shedRetries.Add(1)
			d := time.Duration(r.RetryMs) * time.Millisecond
			time.Sleep(d/2 + time.Duration(mrand.Int63n(int64(d)+1)))
			continue
		}
		if try >= 4 {
			return r, errno
		}
		c.logf("%s p=%d n=%q: EBUSY (%s), retrying", req.Op, req.Parent, req.Name, detail(r))
		time.Sleep(time.Duration(50*(try+1)) * time.Millisecond)
	}
}

// refusedHere: publish answer r is a refusal of this client's own (writeReq). It
// gets what metad's has: the file as it is now.
func (c *Client) refusedHere(r *wire2.Resp, ino uint64, deadline time.Time) (*wire2.Resp, syscall.Errno) {
	g, errno := c.call1(wire2.Req{Op: wire2.OGetattr, Ino: ino}, deadline)
	if errno != 0 {
		return g, errno
	}
	r.Inode = g.Inode
	return r, syscall.ENOLCK
}

func (c *Client) call1(req wire2.Req, deadline time.Time) (*wire2.Resp, syscall.Errno) {
	c.stats.reqs.Add(1)
	rl, err := c.k.doLD(wire2.ReqL{Req: req}, deadline)
	if err != nil {
		c.logf("%s ino=%d p=%d n=%q: %v", req.Op, req.Ino, req.Parent, req.Name, err)
		return nil, reqErrno(err)
	}
	r := &rl.Resp
	if r.Errno != 0 {
		switch r.Errno {
		case wire2.EIO:
			c.logf("%s ino=%d n=%q: EIO %s", req.Op, req.Ino, req.Name, r.Detail)
		case wire2.EFORGOT:
			c.logf("%s ino=%d p=%d n=%q id=%d: %s", req.Op, req.Ino, req.Parent, req.Name, req.ID, r.Detail)
			c.abandon(&req)
		}
		return r, localErrno(r.Errno)
	}
	return r, 0
}

// localErrno maps wire2's Linux errno numbers to this platform's.
func localErrno(e int) syscall.Errno {
	switch e {
	case wire2.ENOENT:
		return syscall.ENOENT
	case wire2.EIO, wire2.EFORGOT:
		return syscall.EIO
	case wire2.EEXIST:
		return syscall.EEXIST
	case wire2.EXDEV:
		return syscall.EXDEV
	case wire2.ENOTDIR:
		return syscall.ENOTDIR
	case wire2.EISDIR:
		return syscall.EISDIR
	case wire2.EINVAL:
		return syscall.EINVAL
	case wire2.ENOSPC:
		return syscall.ENOSPC
	case wire2.ENOTEMPTY:
		return syscall.ENOTEMPTY
	case wire2.ESTALE:
		return syscall.ESTALE
	case wire2.EUNKNOWN: // wire-only (doLD resolves it); never surfaced as such: an unknown outcome
		return syscall.ETIMEDOUT
	case wire2.EBUSY:
		return syscall.EBUSY
	case wire2.EAGAIN:
		return syscall.EAGAIN
	case wire2.ENODATA:
		return syscall.ENODATA
	case wire2.E2BIG:
		return syscall.E2BIG
	case wire2.ERANGE:
		return syscall.ERANGE
	case wire2.ENOTSUP:
		return syscall.ENOTSUP
	}
	return syscall.Errno(e)
}
