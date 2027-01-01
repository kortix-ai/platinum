package nodefsrelay

// A program reads a file to its end while another client adds to it.
//
// The kernel asks for a file's attributes when a read goes past the size it
// knows. It does not take the answer if it was told since it asked that the
// file changed, and every notification about the file tells it so, also the
// one that comes because another program opens it. The read then ends at the
// size from before, though the file was longer when the program opened it.
// Holding such a notification until the answer is written does not end that:
// the program that asked takes the answer over itself, when it runs next.
//
// So the kernel is told a larger size ahead of the answer that brings it
// (grow), and whether it takes the answer no longer matters: it asks again for
// the rest. The page with the old end goes first, for it holds zeros after it;
// the kernel does the same when it takes a size from an answer. If it does not
// let go of that page, or does not take the size, it is told nothing. No
// notification waits for any of this.
//
// Only a size that is larger than the kernel's costs anything. The relay keeps
// the least the kernel can have (sizes.least): what an answer brought when it
// was not larger, what was told ahead of one, and where a write of this guest
// ended. An answer about a file it knows nothing of is taken as it was before.
// The kernel may have refused that one, and have an older, smaller size, so all
// its pages of the file go when the next size is told (unsure).
//
// An answer from before this guest cut the file must not bring the old size
// back. So one asked for before that request was answered is passed on as it
// is. The kernel takes the size in the answer to any SETATTR, also a smaller
// one, so that answer waits for the sizes being told.
//
// Nothing waits in a circle. What is told waits for pages that are locked until
// a READ or a WRITE is answered, and those answers wait for no attributes. The
// program that asks holds no page. If it takes longer than half a second, the
// answer goes on without it.

import (
	"encoding/binary"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

const (
	sizeFiles = 1 << 16 // sizes kept, some 3 MiB

	// sizeSteps times sizeStep is how long an answer may wait (see check).
	sizeSteps = 5
	sizeStep  = 100 * time.Millisecond

	fattrSize = 1 << 3 // FATTR_SIZE, in fuse_setattr_in.valid
)

type sizes struct {
	mu    sync.Mutex
	least map[uint64]kernelSize // by node
	full  bool                  // one was given up for another: a file not in least may be known to the kernel
	asks  map[uint64]uint64     // GETATTRs out: their node, by unique
	sets  map[uint64]sizeSet    // SETATTRs and OPENs out that set the kernel's size, by unique
	tells map[*sizeTell]uint64  // sizes being told: their node

	told atomic.Uint64
}

type kernelSize struct {
	least  uint64 // the kernel takes the file to be at least this long
	unsure bool   // or it has a size from before
}

type sizeSet struct {
	node uint64
	cut  bool // to the size asked for, or to none
}

type sizeTell struct {
	cut  bool // the file is being cut: the size is not true any more
	done chan struct{}
}

func (z *sizes) init() {
	z.least = map[uint64]kernelSize{}
	z.asks = map[uint64]uint64{}
	z.sets = map[uint64]sizeSet{}
	z.tells = map[*sizeTell]uint64{}
}

// request notes a request before it is sent.
func (z *sizes) request(msg []byte) {
	if len(msg) < nodefswire.FuseInHeaderLen+8 {
		return
	}
	op, unique, node := binary.LittleEndian.Uint32(msg[4:]), binary.LittleEndian.Uint64(msg[8:]), binary.LittleEndian.Uint64(msg[16:])
	in := msg[nodefswire.FuseInHeaderLen:]
	var size uint64
	cut := true
	switch {
	case op == opGetattr:
	case op == opOpen && binary.LittleEndian.Uint32(in)&unix.O_TRUNC != 0:
	case op == opSetattr && len(in) >= 24:
		size, cut = binary.LittleEndian.Uint64(in[16:]), binary.LittleEndian.Uint32(in)&fattrSize != 0
	default:
		return
	}
	z.mu.Lock()
	defer z.mu.Unlock()
	if op == opGetattr {
		for _, s := range z.sets {
			if s.node == node && s.cut {
				return
			}
		}
		z.asks[unique] = node
		return
	}
	z.sets[unique] = sizeSet{node, cut}
	if !cut {
		return
	}
	z.lower(node, size)
	for u, n := range z.asks {
		if n == node {
			delete(z.asks, u)
		}
	}
	for t, n := range z.tells {
		if n == node {
			t.cut = true
		}
	}
}

// lower: the kernel may take the file to be only this long now. mu held.
func (z *sizes) lower(node, size uint64) {
	if k, ok := z.least[node]; ok && size < k.least {
		k.least = size
		z.least[node] = k
	}
}

// keep notes what the kernel can have. mu held.
func (z *sizes) keep(node uint64, k kernelSize) {
	if _, ok := z.least[node]; !ok && len(z.least) >= sizeFiles {
		z.full = true
		for n := range z.least {
			delete(z.least, n)
			break
		}
	}
	z.least[node] = k
}

// named: body answers a request for a name, with its file's attributes. The
// kernel has their size if it did not know the file.
func (z *sizes) named(body []byte) {
	if len(body) < entryOut {
		return
	}
	size, ok := fileSize(body[entryOut-nodefswire.AttrLen:])
	if !ok {
		return
	}
	node := binary.LittleEndian.Uint64(body)
	z.mu.Lock()
	defer z.mu.Unlock()
	if k, ok := z.least[node]; !ok {
		z.keep(node, kernelSize{size, z.full})
	} else if size < k.least {
		z.keep(node, kernelSize{size, k.unsure})
	}
}

// wrote: the kernel hears that a write of this guest ended at end.
func (z *sizes) wrote(node, end uint64) {
	z.mu.Lock()
	defer z.mu.Unlock()
	if k, ok := z.least[node]; ok && k.least < end {
		z.least[node] = kernelSize{least: end}
	}
}

// fileSize is the size in attr, if that is a file's.
func fileSize(attr []byte) (uint64, bool) {
	return binary.LittleEndian.Uint64(attr[8:]), binary.LittleEndian.Uint32(attr[60:])&syscall.S_IFMT == syscall.S_IFREG
}

// holdSize takes answer p if the kernel must be told a size first, or if p sets
// the size of a file while one is being told. It reports whether it did; the
// reader goes on at once.
func (r *Relay) holdSize(p []byte) bool {
	z := &r.sizes
	unique, body := binary.LittleEndian.Uint64(p[8:]), p[nodefswire.FuseOutHeaderLen:]
	var size uint64
	var ok bool // it brings a file's size
	if binary.LittleEndian.Uint32(p[4:]) == 0 && len(body) >= 16+nodefswire.AttrLen {
		size, ok = fileSize(body[16:])
	}
	z.mu.Lock()
	if s, set := z.sets[unique]; set {
		delete(z.sets, unique)
		var wait []*sizeTell
		for t, n := range z.tells {
			if n == s.node {
				wait = append(wait, t)
			}
		}
		if wait == nil {
			if ok {
				z.lower(s.node, size)
			}
			z.mu.Unlock()
			return false
		}
		z.mu.Unlock()
		r.later(p, func() {
			for _, t := range wait {
				<-t.done
			}
			if ok {
				z.mu.Lock()
				z.lower(s.node, size)
				z.mu.Unlock()
			}
		})
		return true
	}
	node, asked := z.asks[unique]
	delete(z.asks, unique)
	k, known := z.least[node]
	if !ok || !asked || !known || size <= k.least {
		if ok && asked {
			z.keep(node, kernelSize{size, k.unsure || !known})
		}
		z.mu.Unlock()
		return false
	}
	t := &sizeTell{done: make(chan struct{})}
	z.tells[t] = node
	z.mu.Unlock()
	r.later(p, func() {
		defer close(t.done)
		c := &check{r: r, w: &fileWrite{node: node}, end: size, step: time.NewTicker(sizeStep), left: sizeSteps}
		defer c.step.Stop()
		page := k.least &^ (pageSize - 1)
		if k.unsure {
			page = 0
		}
		ok := c.evict(page, page+pageSize, 0, func([]byte) bool { return false })
		z.mu.Lock()
		ok = ok && !t.cut
		z.mu.Unlock()
		ok = ok && c.grow()
		if ok {
			z.told.Add(1)
		}
		z.mu.Lock()
		defer z.mu.Unlock()
		delete(z.tells, t)
		if ok && !t.cut {
			z.keep(node, kernelSize{least: max(size, z.least[node].least)})
		}
	})
	return true
}

// later does f and then gives the kernel answer p.
func (r *Relay) later(p []byte, f func()) {
	p = append([]byte(nil), p...)
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		f()
		if !r.stopped() && r.toKernel(p) == unix.ENODEV {
			r.fail(errClosedDev)
		}
	}()
}
