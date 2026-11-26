// Package checker is the sfs history checker: concurrent clients
// speak wire2 to metad, every op is recorded with its invocation/completion
// window and result, and the history is checked against a sequential model
// replayed in commit (versionstamp) order.
package checker

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Client is a reconnecting wire2 client. A request is retried on every new
// connection with the same request id until a response arrives, so with the
// same (ClientID, Epoch) metad's idempotency records make retries safe.
type Client struct {
	Addr, Vol, Cid, Ep string
	Sub                bool
	All                bool                          // at a hostd: the unfiltered stream
	Interest           func() (attrs, dirs []uint64) // at a hostd: declared on every connect
	OnEvents           func(es []wire2.Event, head string)
	OnRecall           func(wire2.Recall)
	OnReconnect        func()

	mu      sync.Mutex
	nc      net.Conn
	gen     int
	pend    map[uint64]*call
	id      uint64
	closed  bool
	from    string // subscriber resume stamp
	wmu     sync.Mutex
	Reconns int
	ai      int    // index into Addrs(Addr) (comma list = failover set)
	Cur     string // address of the live connection
}

// Failovers counts reconnects that landed on a different metad than before.
var Failovers atomic.Int64

type call struct {
	frame []byte
	ch    chan *wire2.RespL
}

func NewEpoch() string {
	var b [6]byte
	rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func Dial(addr, vol, cid string, sub bool, onEv func([]wire2.Event, string)) *Client {
	return DialWith(&Client{Addr: addr, Vol: vol, Cid: cid, Sub: sub, OnEvents: onEv})
}

// DialWith connects a client set up by the caller (All, Interest, OnRecall...).
func DialWith(c *Client) *Client {
	c.Ep, c.pend = NewEpoch(), map[uint64]*call{}
	c.ai = wire.StartIndex(c.Cid, len(wire.Addrs(c.Addr)))
	c.connectLoop(0)
	return c
}

func (c *Client) connectOnce() (net.Conn, *bufio.Reader, error) {
	addrs := wire.Addrs(c.Addr)
	c.mu.Lock()
	addr := addrs[c.ai%len(addrs)]
	c.mu.Unlock()
	nc, err := wire.DialTuned(addr, 3*time.Second)
	if err != nil {
		c.mu.Lock()
		c.ai++ // next metad on the next attempt
		c.mu.Unlock()
		return nil, nil, err
	}
	c.mu.Lock()
	from := c.from
	c.mu.Unlock()
	h := wire2.Hello{Volume: c.Vol, ClientID: c.Cid, Epoch: c.Ep, Create: true, Subscribe: c.Sub, FromStamp: from, All: c.All}
	if c.Interest != nil {
		h.Interest, h.InterestDirs = c.Interest()
	}
	nc.SetDeadline(time.Now().Add(10 * time.Second))
	if err := wire.WriteFrame(nc, wire2.FHello, h); err != nil {
		nc.Close()
		return nil, nil, err
	}
	br := bufio.NewReaderSize(nc, 256<<10)
	typ, js, _, err := wire.ReadFrame(br)
	if err != nil || typ != wire2.FHelloOK {
		nc.Close()
		if err == nil {
			err = net.ErrClosed
		}
		return nil, nil, err
	}
	nc.SetDeadline(time.Time{})
	var ok wire2.HelloOK
	json.Unmarshal(js, &ok)
	c.mu.Lock()
	if c.Cur != "" && c.Cur != addr {
		if n := Failovers.Add(1); n <= 40 {
			log.Printf("check: failover %s %s -> %s at %d", c.Cid, c.Cur, addr, time.Now().UnixMilli())
		}
	}
	c.Cur = addr
	if c.from == "" {
		c.from = ok.Head
	}
	c.mu.Unlock()
	return nc, br, nil
}

// connectLoop (re)connects until it succeeds, then resends pending requests.
func (c *Client) connectLoop(oldGen int) {
	c.mu.Lock()
	if c.gen != oldGen || c.closed {
		c.mu.Unlock()
		return
	}
	if c.nc != nil {
		c.nc.Close()
		if oldGen != 0 {
			c.ai++ // the metad we were on may be the sick one: try the next first
		}
	}
	c.nc = nil
	c.mu.Unlock()
	for i := 0; ; i++ {
		nc, br, err := c.connectOnce()
		if err == nil {
			c.mu.Lock()
			if c.closed {
				c.mu.Unlock()
				nc.Close()
				return
			}
			c.gen++
			gen := c.gen
			c.nc = nc
			if oldGen != 0 || i > 0 {
				c.Reconns++
			}
			var frames [][]byte
			for _, p := range c.pend {
				frames = append(frames, p.frame)
			}
			c.mu.Unlock()
			go c.reader(nc, br, gen)
			c.wmu.Lock()
			for _, f := range frames {
				nc.Write(f)
			}
			c.wmu.Unlock()
			if c.OnReconnect != nil && oldGen != 0 {
				c.OnReconnect()
			}
			return
		}
		c.mu.Lock()
		closed := c.closed
		c.mu.Unlock()
		if closed {
			return
		}
		time.Sleep(time.Duration(min(i+1, 10)) * 100 * time.Millisecond)
	}
}

func (c *Client) reader(nc net.Conn, br *bufio.Reader, gen int) {
	for {
		typ, js, pl, err := wire.ReadFrame(br)
		if err != nil {
			go c.connectLoop(gen)
			return
		}
		switch typ {
		case wire2.FResp:
			var r wire2.RespL
			json.Unmarshal(js, &r)
			if r.DataLen > 0 && r.DataLen <= len(pl) {
				r.Data = pl[:r.DataLen]
			}
			c.mu.Lock()
			p := c.pend[r.ID]
			delete(c.pend, r.ID)
			c.mu.Unlock()
			if p != nil {
				p.ch <- &r
			}
		case wire2.FEvents:
			var es wire2.Events
			json.Unmarshal(js, &es)
			if len(es.Events) > 0 {
				c.mu.Lock()
				c.from = es.Events[len(es.Events)-1].Stamp
				c.mu.Unlock()
			}
			if c.OnEvents != nil {
				c.OnEvents(es.Events, es.Head)
			}
		case wire2.FResync:
			if c.OnEvents != nil {
				c.OnEvents(nil, "RESYNC")
			}
		case wire2.FRecall:
			var rc wire2.Recall
			json.Unmarshal(js, &rc)
			if c.OnRecall != nil {
				go c.OnRecall(rc)
			}
		}
	}
}

// Do sends r and waits for its response across reconnects. nil = no
// response within timeout (unknown outcome).
func (c *Client) Do(r wire2.ReqL, timeout time.Duration) (*wire2.RespL, uint64) {
	return c.do(r, timeout, nil)
}

// Go sends r now and returns once it is written, so requests sent by
// successive Go calls reach the server in call order; the reply arrives on
// the returned channel (nil if none came within timeout).
func (c *Client) Go(r wire2.ReqL, timeout time.Duration) <-chan *wire2.RespL {
	ch := make(chan *wire2.RespL, 1)
	sent := make(chan struct{})
	go func() {
		resp, _ := c.do(r, timeout, func() { close(sent) })
		ch <- resp
	}()
	<-sent
	return ch
}

func (c *Client) do(r wire2.ReqL, timeout time.Duration, sent func()) (*wire2.RespL, uint64) {
	c.mu.Lock()
	c.id++
	r.ID = c.id
	var buf bytes.Buffer
	var pl []byte
	if r.Op == wire2.OBatch {
		pl = wire2.EncodeBatch(&r)
	} else {
		r.DataLen = len(r.Data)
		pl = r.Data
	}
	wire.WriteFrame(&buf, wire2.FReq, r, pl)
	p := &call{frame: buf.Bytes(), ch: make(chan *wire2.RespL, 1)}
	c.pend[r.ID] = p
	nc := c.nc
	c.mu.Unlock()
	if nc != nil {
		c.wmu.Lock()
		nc.Write(p.frame) // on failure the reader reconnects and resends
		c.wmu.Unlock()
	}
	if sent != nil {
		sent()
	}
	end := time.Now().Add(timeout)
	for try := 0; ; try++ {
		select {
		case resp := <-p.ch:
			if resp == nil || resp.Errno != wire2.EUNKNOWN {
				return resp, r.ID
			}
			// the store could not say whether it committed: the same id again (the idempotency record answers)
			UnknownRetries.Add(1)
			wait := time.Duration(min(50*(try+1), 1000)) * time.Millisecond
			if time.Until(end) < wait {
				return nil, r.ID // still unknown at the timeout: an unknown outcome
			}
			time.Sleep(wait)
			c.mu.Lock()
			c.pend[r.ID] = p
			nc = c.nc
			c.mu.Unlock()
			if nc != nil {
				c.wmu.Lock()
				nc.Write(p.frame)
				c.wmu.Unlock()
			}
		case <-time.After(time.Until(end)):
			c.mu.Lock()
			delete(c.pend, r.ID)
			c.mu.Unlock()
			return nil, r.ID
		}
	}
}

// UnknownRetries counts re-sends after an EUNKNOWN reply (outcome unknown at the store).
var UnknownRetries atomic.Int64

// Fire sends r without waiting (used right before Abandon).
func (c *Client) Fire(r wire2.ReqL) uint64 {
	c.mu.Lock()
	c.id++
	r.ID = c.id
	var buf bytes.Buffer
	var pl []byte
	if r.Op == wire2.OBatch {
		pl = wire2.EncodeBatch(&r)
	} else {
		r.DataLen = len(r.Data)
		pl = r.Data
	}
	wire.WriteFrame(&buf, wire2.FReq, r, pl)
	nc := c.nc
	c.mu.Unlock()
	if nc != nil {
		c.wmu.Lock()
		nc.Write(buf.Bytes())
		c.wmu.Unlock()
	}
	return r.ID
}

// Abandon simulates a client crash: the connection drops and nothing is retried.
func (c *Client) Abandon() {
	c.mu.Lock()
	c.closed = true
	if c.nc != nil {
		c.nc.Close()
	}
	c.pend = map[uint64]*call{}
	c.mu.Unlock()
}

func (c *Client) Close() { c.Abandon() }
