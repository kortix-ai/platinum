// Package netfault is a TCP proxy that can partition a client from a server
// without touching any firewall. Cut makes every connection
// through it go silent in both directions, as a packet-dropping partition
// does: nothing is closed, bytes are held, new connections are accepted but
// carry nothing. Heal resumes forwarding (held bytes flow, like
// retransmissions after the partition heals). Reset closes everything.
// SetDelay adds one-way latency to every byte (a far server: a store across
// regions), in order, each direction.
package netfault

import (
	"io"
	"net"
	"sync"
	"sync/atomic"
	"time"
)

type Proxy struct {
	ln     net.Listener
	target string

	mu    sync.Mutex
	cond  *sync.Cond
	cut   bool
	conns map[net.Conn]bool
	Cuts  int
	delay atomic.Int64 // ns each byte is held, each direction
}

// SetDelay holds every byte d before forwarding it (each direction, so a
// round trip gains 2d), for connections made from now on.
func (p *Proxy) SetDelay(d time.Duration) { p.delay.Store(int64(d)) }

// Listen starts a proxy on addr ("127.0.0.1:0") forwarding to target.
func Listen(addr, target string) (*Proxy, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	p := &Proxy{ln: ln, target: target, conns: map[net.Conn]bool{}}
	p.cond = sync.NewCond(&p.mu)
	go p.accept()
	return p, nil
}

func (p *Proxy) Addr() string { return p.ln.Addr().String() }

func (p *Proxy) accept() {
	for {
		c, err := p.ln.Accept()
		if err != nil {
			return
		}
		go p.serve(c)
	}
}

func (p *Proxy) serve(c net.Conn) {
	p.wait()
	s, err := net.DialTimeout("tcp", p.target, 5*time.Second)
	if err != nil {
		c.Close()
		return
	}
	p.mu.Lock()
	p.conns[c], p.conns[s] = true, true
	p.mu.Unlock()
	go p.pipe(s, c)
	p.pipe(c, s)
}

// pipe copies src → dst, holding bytes while cut.
func (p *Proxy) pipe(dst, src net.Conn) {
	defer func() {
		dst.Close()
		src.Close()
		p.mu.Lock()
		delete(p.conns, dst)
		delete(p.conns, src)
		p.mu.Unlock()
	}()
	if d := time.Duration(p.delay.Load()); d > 0 {
		p.pipeDelayed(dst, src, d)
		return
	}
	buf := make([]byte, 64<<10)
	for {
		p.wait()
		n, err := src.Read(buf)
		if n > 0 {
			p.wait() // read while cut: hold it until healed
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return
			}
		}
		if err != nil {
			if err != io.EOF {
				return
			}
			return
		}
	}
}

// pipeDelayed: pipe with every read held d before it is written, in order.
func (p *Proxy) pipeDelayed(dst, src net.Conn, d time.Duration) {
	type seg struct {
		at time.Time
		b  []byte
	}
	ch, quit := make(chan seg, 4096), make(chan struct{})
	defer close(quit)
	go func() {
		defer close(ch)
		buf := make([]byte, 64<<10)
		for {
			n, err := src.Read(buf)
			if n > 0 {
				select {
				case ch <- seg{time.Now(), append([]byte(nil), buf[:n]...)}:
				case <-quit:
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	for sg := range ch {
		time.Sleep(time.Until(sg.at.Add(d)))
		p.wait()
		if _, err := dst.Write(sg.b); err != nil {
			return
		}
	}
}

func (p *Proxy) wait() {
	p.mu.Lock()
	for p.cut {
		p.cond.Wait()
	}
	p.mu.Unlock()
}

// Cut partitions every current and future connection until Heal.
func (p *Proxy) Cut() {
	p.mu.Lock()
	p.cut = true
	p.Cuts++
	p.mu.Unlock()
}

func (p *Proxy) Heal() {
	p.mu.Lock()
	p.cut = false
	p.cond.Broadcast()
	p.mu.Unlock()
}

func (p *Proxy) IsCut() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cut
}

// Reset closes every connection (the peer sees a reset/EOF).
func (p *Proxy) Reset() {
	p.mu.Lock()
	for c := range p.conns {
		c.Close()
	}
	p.mu.Unlock()
}

func (p *Proxy) Close() {
	p.ln.Close()
	p.Heal()
	p.Reset()
}
