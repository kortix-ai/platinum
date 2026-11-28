package main

import (
	"fmt"
	"net"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// mcli is a minimal pipelining wire2 client.
type mcli struct {
	nc    net.Conn
	wmu   sync.Mutex
	id    atomic.Uint64
	mu    sync.Mutex
	wait  map[uint64]chan *wire2.RespL
	onEv  func([]wire2.Event)
	onRc  func(wire2.Recall)
	hello wire2.HelloOK
	dead  chan struct{}
}

func (c *mcli) send(r wire2.Req) <-chan *wire2.Resp {
	out := make(chan *wire2.Resp, 1)
	in := c.sendL(wire2.ReqL{Req: r})
	go func() { out <- &(<-in).Resp }()
	return out
}

func (c *mcli) sendL(r wire2.ReqL) <-chan *wire2.RespL {
	r.ID = c.id.Add(1)
	ch := make(chan *wire2.RespL, 1)
	c.mu.Lock()
	c.wait[r.ID] = ch
	c.mu.Unlock()
	var pl []byte
	if r.Op == wire2.OBatch {
		pl = wire2.EncodeBatch(&r)
	} else {
		r.DataLen = len(r.Data)
		pl = r.Data
	}
	c.wmu.Lock()
	wire.WriteFrame(c.nc, wire2.FReq, r, pl)
	c.wmu.Unlock()
	return ch
}

func (c *mcli) doL(r wire2.ReqL) (*wire2.RespL, error) {
	select {
	case resp := <-c.sendL(r):
		return resp, nil
	case <-c.dead:
		return nil, fmt.Errorf("connection closed")
	case <-time.After(30 * time.Second):
		return nil, fmt.Errorf("timeout")
	}
}

func (c *mcli) do(r wire2.Req) (*wire2.Resp, error) {
	select {
	case resp := <-c.send(r):
		return resp, nil
	case <-c.dead:
		return nil, fmt.Errorf("connection closed")
	case <-time.After(30 * time.Second):
		return nil, fmt.Errorf("timeout")
	}
}
