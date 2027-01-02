package nodefsrelay

// A program finds the end of a file that another client changes.
//
// The kernel asks for a file's attributes when a program reads to the end, or
// seeks to it. It does not take the answer if it was told since it asked that
// the file changed, and every notification about the file tells it so, also the
// one that comes because another program opens it. The program then goes on with
// the size from before: a read ends too early, and what it writes at "the end"
// lands on the other client's bytes. Holding such a notification until the
// answer is written does not end that: the program that asked takes the answer
// over itself, when it runs next.
//
// So when an answer brings another size than the kernel has, the relay stats
// the file, as any program can, before it passes the answer on. The kernel asks
// again, and when the stat is done it has taken that answer, which is newer than
// the program's question. If it did not take it, for the same reason as above,
// the relay stats again, and after so many times (sizeTries) leaves it as it was
// without the relay. The first answer is too old for the kernel then.
//
// The relay's questions go to the server like any other. Only the first is
// answered here, with the answer the program is waiting for, if the kernel has
// heard nothing since the program asked.
//
// Nothing else is told to the kernel. It changes the size itself, drops the
// pages that go with it, and may find the file shorter than before. All this is
// as if another program had called stat.
//
// The relay finds the file by the handle the kernel gives out for it
// (name_to_handle_at), made of the node and its generation. An O_PATH descriptor
// on that opens nothing at the server, and is on a mount of the relay's own, so
// that the one the programs use can be removed. If there is none (no
// CAP_DAC_READ_SEARCH, a file the relay knows nothing of), the answer goes on as
// it is.
//
// What a program sees: its read at the end, its seek or its stat takes one
// question longer, seldom a few. It waits for nothing of its own. The stat waits
// for what the program's own question would wait for: an answer of the server,
// and the pages that are locked until a READ or a WRITE is answered. Those
// answers wait for no attributes, and the reader of the relay goes on meanwhile.

import (
	"encoding/binary"
	"math"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
	"golang.org/x/sys/unix"
)

const (
	sizeFiles = 1 << 16 // files known, some 4 MiB

	// sizeTries is how often the kernel is made to ask at most, some 4 ms. It
	// takes no answer if the file changes in the time of each question, or while
	// a program of this guest is in the middle of a write that makes it longer.
	sizeTries = 20

	// sizeAsks is how many programs' answers wait for the relay's questions at a
	// time: each takes a thread and a descriptor. The others go on as they are.
	// No more descriptors than that are kept either.
	sizeAsks = 256

	// handleIdle is how long a file's descriptor is kept after the file was found
	// changed: it will change again, and for each new one the kernel has the
	// file's name looked up again.
	handleIdle = 100 * time.Millisecond

	noSize = math.MaxUint64 // not known
)

type sizes struct {
	mu    sync.Mutex
	files map[uint64]kernelFile // by node
	full  bool                  // one was given up for another: a file not in files may be known to the kernel
	asks  map[uint64]sizeAsk    // GETATTRs, SETATTRs and READs out, by unique
	stats map[uint32]sizeAnswer // the relay's own questions, by thread

	handles map[uint64]*sizeHandle // by node
	asking  atomic.Int32           // answers that wait

	// seen counts what the kernel hears: all that the server sends, and the
	// WRITEs answered here.
	seen atomic.Uint64

	testOpen func() (fd int, err error) // tests: instead of the file's handle

	anew, tries, here atomic.Uint64 // files asked about again, the questions, and those answered here
}

// kernelFile is a file the kernel knows.
type kernelFile struct {
	gen  uint32
	size uint64 // that the kernel has for it, as far as can be seen here
}

type sizeAsk struct {
	op        uint32
	node      uint64
	off, size uint64 // of a READ
	seen      uint64
}

// sizeAnswer is a program's answer, for the relay's own question too if the
// kernel has heard nothing since the program asked. Else body is nil.
type sizeAnswer struct {
	body []byte
	seen uint64
}

func (z *sizes) init() {
	z.files = map[uint64]kernelFile{}
	z.asks = map[uint64]sizeAsk{}
	z.stats = map[uint32]sizeAnswer{}
	z.handles = map[uint64]*sizeHandle{}
}

// request notes a request before it is sent.
func (z *sizes) request(msg []byte) {
	if len(msg) < nodefswire.FuseInHeaderLen+8 {
		return
	}
	op, unique, node := binary.LittleEndian.Uint32(msg[4:]), binary.LittleEndian.Uint64(msg[8:]), binary.LittleEndian.Uint64(msg[16:])
	in := msg[nodefswire.FuseInHeaderLen:]
	a := sizeAsk{op: op, node: node, seen: z.seen.Load()}
	switch {
	case op == opGetattr || op == opSetattr:
	case op == opRead && len(in) >= 24:
		a.off, a.size = binary.LittleEndian.Uint64(in[8:]), uint64(binary.LittleEndian.Uint32(in[16:]))
	default:
		return
	}
	z.mu.Lock()
	defer z.mu.Unlock()
	if _, own := z.stats[threadOf(msg)]; own && op == opGetattr {
		return
	}
	z.asks[unique] = a
}

// threadOf is the thread that asks request msg.
func threadOf(msg []byte) uint32 { return binary.LittleEndian.Uint32(msg[32:]) }

// answerStat answers a question of the relay's own, if that can be done here.
func (r *Relay) answerStat(msg []byte) bool {
	z := &r.sizes
	if len(msg) < nodefswire.FuseInHeaderLen || binary.LittleEndian.Uint32(msg[4:]) != opGetattr {
		return false
	}
	z.mu.Lock()
	a := z.stats[threadOf(msg)]
	if a.body != nil {
		z.stats[threadOf(msg)] = sizeAnswer{} // the next one is for the server
	}
	z.mu.Unlock()
	if a.body == nil || z.seen.Load() != a.seen {
		return false
	}
	z.here.Add(1)
	r.answer(binary.LittleEndian.Uint64(msg[8:]), 0, a.body)
	return true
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
	node, gen := binary.LittleEndian.Uint64(body), uint32(binary.LittleEndian.Uint64(body[8:]))
	z.mu.Lock()
	defer z.mu.Unlock()
	if f, ok := z.files[node]; ok && f.gen == gen {
		return
	}
	if len(z.files) >= sizeFiles {
		z.full = true
		for n := range z.files {
			delete(z.files, n)
			break
		}
	}
	if z.full {
		size = noSize
	}
	z.files[node] = kernelFile{gen, size}
}

// has: the kernel has this size for node. mu held.
func (z *sizes) has(node, size uint64) {
	if f, ok := z.files[node]; ok && f.size != size {
		f.size = size
		z.files[node] = f
	}
}

// grew: the kernel hears that node has bytes up to end.
func (z *sizes) grew(node, end uint64) {
	z.seen.Add(1)
	z.mu.Lock()
	defer z.mu.Unlock()
	if f, ok := z.files[node]; ok && f.size < end {
		z.has(node, end)
	}
}

// fileSize is the size in attr, if that is a file's.
func fileSize(attr []byte) (uint64, bool) {
	return binary.LittleEndian.Uint64(attr[8:]), binary.LittleEndian.Uint32(attr[60:])&syscall.S_IFMT == syscall.S_IFREG
}

// holdSize takes answer p if it brings the size of a file and the kernel has
// another one. It reports whether it did; the reader goes on at once.
func (r *Relay) holdSize(p []byte) bool {
	z := &r.sizes
	unique, body := binary.LittleEndian.Uint64(p[8:]), p[nodefswire.FuseOutHeaderLen:]
	z.mu.Lock()
	defer z.mu.Unlock()
	a, ok := z.asks[unique]
	if !ok {
		return false
	}
	delete(z.asks, unique)
	f, ok := z.files[a.node]
	if !ok || binary.LittleEndian.Uint32(p[4:]) != 0 {
		return false
	}
	if a.op == opRead {
		// The kernel may take the end of a READ that ended early for the file's.
		if n := uint64(len(body)); n < a.size && a.off+n < f.size {
			z.has(a.node, noSize)
		}
		return false
	}
	if len(body) < 16+nodefswire.AttrLen {
		return false
	}
	size, ok := fileSize(body[16:])
	if !ok {
		return false
	}
	if a.op == opSetattr { // the kernel takes its size in any case
		z.has(a.node, size)
		return false
	}
	if size == f.size && z.handles[a.node] == nil {
		return false // if it has been changing, better look
	}
	if z.asking.Load() == sizeAsks {
		z.has(a.node, noSize) // it may take the answer
		return false
	}
	z.asking.Add(1)
	p = append([]byte(nil), p...)
	var own sizeAnswer
	if seen := z.seen.Load(); seen == a.seen+1 { // p itself
		own = sizeAnswer{p[nodefswire.FuseOutHeaderLen:], seen}
	}
	r.wg.Add(1)
	go func() {
		defer r.wg.Done()
		r.statAnew(a.node, f.gen, size, own)
		z.asking.Add(-1)
		if !r.stopped() && r.toKernel(p) == unix.ENODEV {
			r.fail(errClosedDev)
		}
	}()
	return true
}

// statAnew stats the file until the kernel has taken an answer, if it does not
// have size already. own may answer the first question.
func (r *Relay) statAnew(node uint64, gen uint32, size uint64, own sizeAnswer) {
	h := r.useHandle(node, gen)
	defer r.sizes.putHandle(node, h)
	if h.err != nil {
		return
	}
	has, err := r.statSize(h.fd, unix.AT_STATX_DONT_SYNC)
	if err != nil {
		return
	}
	z := &r.sizes
	if has != size {
		z.anew.Add(1)
		// The kernel says which thread asks: this question is no program's.
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		tid := uint32(unix.Gettid())
		z.mu.Lock()
		z.stats[tid] = own
		if h.timer == nil {
			h.timer = time.AfterFunc(handleIdle, func() { z.closeHandle(node, h) })
		} else {
			h.timer.Reset(handleIdle)
		}
		z.mu.Unlock()
		defer func() {
			z.mu.Lock()
			delete(z.stats, tid)
			z.mu.Unlock()
		}()
	}
	for try := 0; has != size; try++ {
		if try == sizeTries || r.stopped() {
			return
		}
		z.tries.Add(1)
		if size, err = r.statSize(h.fd, unix.AT_STATX_FORCE_SYNC); err != nil {
			return
		}
		if has, err = r.statSize(h.fd, unix.AT_STATX_DONT_SYNC); err != nil {
			return
		}
	}
	z.mu.Lock()
	z.has(node, has)
	z.mu.Unlock()
}

// sizeHandle is a descriptor on a file, kept for handleIdle after the file was
// found changed.
type sizeHandle struct {
	once  sync.Once
	fd    int
	err   error
	timer *time.Timer // closes it, if the file was found changed
	users int
}

// useHandle gives the descriptor on node, which its first user opens.
func (r *Relay) useHandle(node uint64, gen uint32) *sizeHandle {
	z := &r.sizes
	z.mu.Lock()
	h := z.handles[node]
	if h == nil {
		h = &sizeHandle{}
		z.handles[node] = h
	}
	h.users++
	z.mu.Unlock()
	h.once.Do(func() {
		h.fd, h.err = r.openNode(node, gen)
	})
	return h
}

func (z *sizes) putHandle(node uint64, h *sizeHandle) {
	z.mu.Lock()
	defer z.mu.Unlock()
	if h.users--; h.users > 0 || h.timer != nil && len(z.handles) <= sizeAsks {
		return
	}
	delete(z.handles, node)
	if h.err == nil {
		unix.Close(h.fd)
	}
}

func (z *sizes) closeHandle(node uint64, h *sizeHandle) {
	z.mu.Lock()
	defer z.mu.Unlock()
	if h.users > 0 {
		h.timer.Reset(handleIdle)
		return
	}
	if z.handles[node] == h {
		delete(z.handles, node)
		unix.Close(h.fd)
	}
}

// statSize is the size of the file fd is on: the one the kernel has, or the one
// the server answers with.
func (r *Relay) statSize(fd, how int) (uint64, error) {
	var st unix.Statx_t
	err := error(unix.EINTR)
	for err == unix.EINTR {
		err = unix.Statx(fd, "", unix.AT_EMPTY_PATH|how, unix.STATX_SIZE, &st)
	}
	if err == nil && uint64(st.Dev_major)<<20|uint64(st.Dev_minor) != r.connID {
		err = unix.EXDEV // something else is mounted over it
	}
	return st.Size, err
}

// openNode gives a descriptor on a file the kernel knows, by its handle. It goes
// through a mount of its own, that nobody else sees: the one programs use can be
// removed meanwhile.
func (r *Relay) openNode(node uint64, gen uint32) (fd int, err error) {
	r.sizes.mu.Lock()
	open := r.sizes.testOpen
	r.sizes.mu.Unlock()
	if open != nil {
		return open()
	}
	mnt, err := unix.OpenTree(unix.AT_FDCWD, r.target, unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC)
	if err != nil {
		return -1, err
	}
	defer unix.Close(mnt)
	const fuseHandle = 0x81 // FILEID_INO64_GEN
	h := binary.LittleEndian.AppendUint32(nil, uint32(node>>32))
	h = binary.LittleEndian.AppendUint32(h, uint32(node))
	h = binary.LittleEndian.AppendUint32(h, gen)
	done := make(chan struct{})
	go func() {
		defer close(done)
		// A handle is looked up in the mount of the working directory. This
		// thread has one of its own, and ends here: it is not unlocked.
		runtime.LockOSThread()
		if err = unix.Unshare(unix.CLONE_FS); err != nil {
			return
		}
		if err = unix.Fchdir(mnt); err != nil {
			return
		}
		// Go parks the main thread instead of ending it: it must not stay in
		// the mount, which would never go.
		defer unix.Chdir("/")
		fd, err = unix.OpenByHandleAt(unix.AT_FDCWD, unix.NewFileHandle(fuseHandle, h), unix.O_PATH|unix.O_CLOEXEC)
	}()
	<-done
	return fd, err
}
