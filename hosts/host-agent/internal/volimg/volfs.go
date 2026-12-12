package volimg

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/procspawn"
)

// DefaultHelper is where the installer puts pt-volfs.
const DefaultHelper = "/usr/local/bin/pt-volfs"

// ImageIO is what pt-volfs sees through fd 3: the layered image.
type ImageIO interface {
	ReadAt(p []byte, off int64) (int, error)
	WriteAt(p []byte, off int64) (int, error)
}

// VolfsError is an errno plus the helper's message. errors.Is(err,
// syscall.ENOENT) and friends work on it.
type VolfsError struct {
	Errno syscall.Errno
	Op    string
	Msg   string
}

func (e *VolfsError) Error() string {
	return fmt.Sprintf("pt-volfs %s: %s (%v)", e.Op, e.Msg, e.Errno)
}
func (e *VolfsError) Unwrap() error { return e.Errno }

// Attrs are the settable attributes of a new or changed entry.
type Attrs struct {
	Mode    uint32 // permission bits (the type comes from the call)
	UID     uint32
	GID     uint32
	AtimeNs int64
	MtimeNs int64
	CtimeNs int64
}

// AttrsOf copies an entry's attributes.
func AttrsOf(e *Entry) Attrs {
	return Attrs{Mode: e.Mode, UID: e.UID, GID: e.GID, AtimeNs: e.MtimeNs, MtimeNs: e.MtimeNs, CtimeNs: e.CtimeNs}
}

// AllocRun asks pt-volfs to allocate NBlk fs blocks at logical block LBlk,
// preferring a physical start whose position modulo 1 MiB is Phase blocks
// (NoPhase: anywhere). Matching the source phase lets whole 1 MiB image
// blocks be shared instead of copied.
type AllocRun struct {
	LBlk  uint64
	NBlk  uint64
	Phase uint32
}

// NoPhase lets pt-volfs place a run anywhere.
const NoPhase = ^uint32(0)

// DirEnt is one directory entry.
type DirEnt struct {
	Name string
	Ino  uint32
	FT   uint8
}

// Geometry locates the inode tables.
type Geometry struct {
	BlockSize      uint32
	InodesPerGroup uint32
	InodeSize      uint32
	ItableBlocks   uint32
	ItableLoc      []uint64 // per group
}

// StatFS is the filesystem usage.
type StatFS struct {
	Blocks, FreeBlocks, Overhead uint64
	Inodes, FreeInodes           uint64
	FirstIno, BlockSize          uint32
}

// UsedBytes is df's "used": data and metadata beyond the fixed overhead.
func (s StatFS) UsedBytes() int64 {
	used := int64(s.Blocks) - int64(s.FreeBlocks) - int64(s.Overhead)
	return max(used, 0) * int64(s.BlockSize)
}

// Files counts inodes in use beyond the reserved ones.
func (s StatFS) Files() int64 {
	n := int64(s.Inodes) - int64(s.FreeInodes) - int64(s.FirstIno) + 1
	return max(n, 0)
}

// FSOpenInfo is what OPEN reports.
type FSOpenInfo struct {
	Blocks     uint64
	BlockSize  uint32
	UUID       [16]byte
	FreeBlocks uint64
	Inodes     uint64
	FreeInodes uint64
	InodeSize  uint32
}

// UUIDString formats the fs uuid.
func (i FSOpenInfo) UUIDString() string {
	u := i.UUID
	return fmt.Sprintf("%x-%x-%x-%x-%x", u[0:4], u[4:6], u[6:8], u[8:10], u[10:16])
}

// VolfsOptions starts a helper.
type VolfsOptions struct {
	Helper string // default DefaultHelper
	RW     bool
	// ReplayJournal replays a dirty journal before opening (crash-consistent
	// epochs). The replayed blocks land in the image through ImageIO.
	ReplayJournal bool
	// CPUSeconds caps the helper's CPU time (RLIMIT_CPU); 0 leaves it
	// unbounded. The journal it replays is guest-written.
	CPUSeconds uint64
	// ReplayMarks asks a ReplayJournal for marks: the replay starts at
	// ReplayFrom when the log still has it, and Volfs.ReplayOut says where
	// it ended (JournalMark). A helper too old for marks replays the whole
	// log and leaves ReplayOut nil.
	ReplayMarks bool
	ReplayFrom  *JournalMark
}

// JournalMark is where a journal replay ended, for the next replay of the
// same journal to start there instead of at the guest's log tail (pt-volfs
// struct jinc). It belongs to the image the replay was committed in: Carry
// names every fs block that replay left a logged version of, with that
// version's transaction, and the next replay takes back each one the whole
// log would still replay from that image.
type JournalMark struct {
	UUID  [16]byte
	Seq   uint32 // the first transaction not replayed
	Block uint32 // the journal block it starts at
	Carry []JournalCarry
}

// JournalCarry is one block a mark carries.
type JournalCarry struct {
	Block uint64
	Seq   uint32
}

// ReplayOutcome is what a replay with marks did.
type ReplayOutcome struct {
	// FromMark: the replay started at ReplayFrom; otherwise it replayed
	// the whole log and Eligible is empty.
	FromMark        bool
	TailSeq, EndSeq uint32
	Next            *JournalMark // nil: the next replay replays the whole log
	Eligible        []uint64     // ReplayFrom's carry the whole log would still replay
}

// sizedIO is an ImageIO that knows its size: every frame the helper sends is
// checked against it before it reaches the image.
type sizedIO interface {
	Size() int64
}

// Volfs is one running pt-volfs helper bound to one image.
type Volfs struct {
	cmd   *exec.Cmd
	in    io.WriteCloser
	out   *bufio.Reader
	sock  *os.File
	img   ImageIO
	mu    sync.Mutex
	ioErr error
	ioMu  sync.Mutex
	done  chan struct{}
	// stderr keeps the tail of what the helper wrote there, for the error
	// a dead helper fails its call with.
	stderr *stderrTail
	// killed is why the host killed the helper (its context ended, or Kill),
	// if it did so while the helper still ran.
	killed   error
	waitOnce sync.Once
	waitErr  error
	// settle: the helper (version < 2) replies before its image writes are
	// in, so every mutating call ends with a flush, whose final image frame
	// the host answers only after applying the ones before it.
	settle bool
	Info   FSOpenInfo
	Replay uint32 // journal blocks replayed at start
	// ReplayOut: what a replay with marks did (VolfsOptions.ReplayMarks).
	ReplayOut *ReplayOutcome
}

const (
	opOpen     = 1
	opStat     = 2
	opIGetN    = 3
	opReadDir  = 4
	opLookup   = 5
	opGeometry = 6
	opMkdir    = 7
	opCreate   = 8
	opSymlink  = 9
	opMknod    = 10
	opSetAttr  = 11
	opRemove   = 12
	opRename   = 13
	opStatFS   = 14
	opFlush    = 15
	opFsck     = 16
	opClose    = 17
	opReplay   = 18
)

// helperAcksWrites is the first helper version that settles a command's
// image writes before replying to it.
const helperAcksWrites = 2

var helperVersions sync.Map // path|size|mtime -> int

// helperVersion is the helper's protocol version from --version ("pt-volfs N
// (...)"), 0 when it cannot be read. Cached per binary on disk, so a helper
// replaced under a running agent is asked again.
func helperVersion(path string) int {
	st, err := os.Stat(path)
	if err != nil {
		return 0
	}
	key := fmt.Sprintf("%s|%d|%d", path, st.Size(), st.ModTime().UnixNano())
	if n, ok := helperVersions.Load(key); ok {
		return n.(int)
	}
	out, _ := exec.Command(path, "--version").Output()
	n := 0
	if f := strings.Fields(string(out)); len(f) >= 2 && f[0] == "pt-volfs" {
		n, _ = strconv.Atoi(f[1])
	}
	helperVersions.Store(key, n)
	return n
}

// StartVolfs runs the helper against img. The helper runs as nobody when the
// agent is root, with no environment, no inherited fds beyond its three
// pipes and the image socket, and it installs its own seccomp filter.
func StartVolfs(ctx context.Context, opts VolfsOptions, img ImageIO) (*Volfs, error) {
	helper := opts.Helper
	if helper == "" {
		helper = DefaultHelper
	}
	// A read-write open (the files gateway's: a file write, an upload, a
	// merge) is refused before the helper writes anything to an image the
	// host cannot write (FilesRefusal). A superblock that cannot be read is
	// an error, not an image without features.
	if opts.RW {
		sb := make([]byte, 1024)
		if n, err := img.ReadAt(sb, 1024); n < len(sb) {
			if err == nil {
				err = io.ErrUnexpectedEOF
			}
			return nil, fmt.Errorf("volfs: read the superblock (%d of %d bytes): %w", n, len(sb), err)
		}
		if err := FilesRefusal(Ext4Unsupported(sb)); err != nil {
			log.Printf("[volfs] refused a read-write open: %v", err)
			return nil, fmt.Errorf("volfs: %w", err)
		}
	}
	fds, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("volfs: socketpair: %w", err)
	}
	mine := os.NewFile(uintptr(fds[0]), "volfs-img")
	theirs := os.NewFile(uintptr(fds[1]), "volfs-img-child")
	cmd := exec.Command(helper, "serve")
	cmd.Env = []string{}
	cmd.Dir = "/"
	cmd.ExtraFiles = []*os.File{theirs}
	tail := &stderrTail{w: os.Stderr}
	cmd.Stderr = tail
	cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL, Setpgid: true}
	if os.Geteuid() == 0 {
		cmd.SysProcAttr.Credential = &syscall.Credential{Uid: 65534, Gid: 65534, Groups: []uint32{}}
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		mine.Close()
		theirs.Close()
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		mine.Close()
		theirs.Close()
		return nil, err
	}
	if err := procspawn.Start(ctx, cmd); err != nil {
		mine.Close()
		theirs.Close()
		return nil, fmt.Errorf("volfs: start %s: %w", helper, err)
	}
	theirs.Close()
	// Bound the helper's memory: a hostile image must not balloon it.
	_ = unix.Prlimit(cmd.Process.Pid, unix.RLIMIT_AS, &unix.Rlimit{Cur: 2 << 30, Max: 2 << 30}, nil)
	if opts.CPUSeconds > 0 {
		_ = unix.Prlimit(cmd.Process.Pid, unix.RLIMIT_CPU, &unix.Rlimit{Cur: opts.CPUSeconds, Max: opts.CPUSeconds + 1}, nil)
	}
	v := &Volfs{cmd: cmd, in: stdin, out: bufio.NewReaderSize(stdout, 256<<10), sock: mine, img: img, done: make(chan struct{}),
		stderr: tail, settle: opts.RW && helperVersion(helper) < helperAcksWrites}
	go v.serveImage()
	go func() {
		select {
		case <-ctx.Done():
			v.markKilled(context.Cause(ctx))
			_ = cmd.Process.Kill()
		case <-v.done:
		}
	}()
	if opts.ReplayJournal {
		var payload []byte
		if opts.ReplayMarks {
			payload = encodeReplayMark(opts.ReplayFrom)
		}
		resp, err := v.call(opReplay, payload)
		if err != nil {
			v.Kill()
			return nil, err
		}
		if len(resp) < 4 {
			v.Kill()
			return nil, errors.New("volfs: short REPLAY reply")
		}
		v.Replay = binary.LittleEndian.Uint32(resp)
		if opts.ReplayMarks && len(resp) > 4 {
			out, err := decodeReplayOutcome(resp[4:])
			if err != nil {
				v.Kill()
				return nil, err
			}
			v.ReplayOut = out
		}
	}
	rw := byte(0)
	if opts.RW {
		rw = 1
	}
	resp, err := v.call(opOpen, []byte{rw})
	if err != nil {
		v.Kill()
		return nil, err
	}
	r := &reader{b: resp}
	v.Info.Blocks = r.u64()
	v.Info.BlockSize = r.u32()
	copy(v.Info.UUID[:], r.take(16))
	v.Info.FreeBlocks = r.u64()
	v.Info.Inodes = r.u64()
	v.Info.FreeInodes = r.u64()
	v.Info.InodeSize = r.u32()
	if r.err {
		v.Kill()
		return nil, errors.New("volfs: short OPEN reply")
	}
	return v, nil
}

// stderrTail forwards the helper's stderr and keeps its last bytes.
type stderrTail struct {
	w   io.Writer
	mu  sync.Mutex
	buf []byte
}

const stderrTailMax = 2048

func (t *stderrTail) Write(p []byte) (int, error) {
	_, _ = t.w.Write(p)
	t.mu.Lock()
	t.buf = append(t.buf, p...)
	if n := len(t.buf); n > stderrTailMax {
		t.buf = append(t.buf[:0], t.buf[n-stderrTailMax:]...)
	}
	t.mu.Unlock()
	return len(p), nil
}

func (t *stderrTail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buf))
}

// serveImage answers the helper's image frames. The helper parses a
// guest-written filesystem, so a frame can name any offset: one outside the
// image is refused with EIO, and a failure below (a bug the frame reached)
// fails this helper's work, never the process serving it.
func (v *Volfs) serveImage() {
	defer close(v.done)
	defer func() {
		if r := recover(); r != nil {
			v.setIOErr(fmt.Errorf("volfs: image frame: %v", r))
			_ = v.sock.Close()
		}
	}()
	size := int64(-1)
	if s, ok := v.img.(sizedIO); ok {
		size = s.Size()
	}
	inside := func(off int64, n int) bool {
		return off >= 0 && (size < 0 || (off <= size && int64(n) <= size-off))
	}
	br := bufio.NewReaderSize(v.sock, 1<<20)
	bw := bufio.NewWriterSize(v.sock, 1<<20)
	var hdr [13]byte
	var buf []byte
	for {
		if _, err := io.ReadFull(br, hdr[:]); err != nil {
			return
		}
		op := hdr[0]
		off := int64(binary.LittleEndian.Uint64(hdr[1:]))
		n := int(binary.LittleEndian.Uint32(hdr[9:]))
		if n > 64<<20 {
			return
		}
		if cap(buf) < n {
			buf = make([]byte, n)
		}
		b := buf[:n]
		var status [4]byte
		switch op {
		case 1:
			if !inside(off, n) {
				v.setIOErr(fmt.Errorf("volfs: read [%d,+%d) outside the image: %w", off, n, syscall.EIO))
				binary.LittleEndian.PutUint32(status[:], 5)
				bw.Write(status[:])
			} else if _, err := v.img.ReadAt(b, off); err != nil {
				v.setIOErr(err)
				binary.LittleEndian.PutUint32(status[:], 5)
				bw.Write(status[:])
			} else {
				bw.Write(status[:])
				bw.Write(b)
			}
			if bw.Flush() != nil {
				return
			}
		case 2:
			if _, err := io.ReadFull(br, b); err != nil {
				return
			}
			if !inside(off, n) {
				v.setIOErr(fmt.Errorf("volfs: write [%d,+%d) outside the image: %w", off, n, syscall.EIO))
			} else if _, err := v.img.WriteAt(b, off); err != nil {
				v.setIOErr(err)
			}
		case 3:
			if v.getIOErr() != nil {
				binary.LittleEndian.PutUint32(status[:], 5)
			}
			bw.Write(status[:])
			if bw.Flush() != nil {
				return
			}
		default:
			return
		}
	}
}

func (v *Volfs) setIOErr(err error) {
	v.ioMu.Lock()
	if v.ioErr == nil {
		v.ioErr = err
	}
	v.ioMu.Unlock()
}

func (v *Volfs) getIOErr() error {
	v.ioMu.Lock()
	defer v.ioMu.Unlock()
	return v.ioErr
}

var opNames = map[byte]string{opOpen: "open", opStat: "stat", opIGetN: "igetn", opReadDir: "readdir",
	opLookup: "lookup", opGeometry: "geometry", opMkdir: "mkdir", opCreate: "create", opSymlink: "symlink",
	opMknod: "mknod", opSetAttr: "setattr", opRemove: "remove", opRename: "rename", opStatFS: "statfs",
	opFlush: "flush", opFsck: "fsck", opClose: "close", opReplay: "replay"}

// mutates: the ops whose image writes the host can race with its own.
func mutates(op byte) bool {
	switch op {
	case opMkdir, opCreate, opSymlink, opMknod, opSetAttr, opRemove, opRename:
		return true
	}
	return false
}

func (v *Volfs) call(op byte, payload []byte) ([]byte, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	body, err := v.callLocked(op, payload)
	if v.settle && mutates(op) {
		// Even after a failed op: a remove can fail after freeing blocks.
		if _, ferr := v.callLocked(opFlush, nil); ferr != nil && err == nil {
			return nil, ferr
		}
	}
	return body, err
}

func (v *Volfs) callLocked(op byte, payload []byte) ([]byte, error) {
	frame := make([]byte, 5, 5+len(payload))
	binary.LittleEndian.PutUint32(frame, uint32(1+len(payload)))
	frame[4] = op
	frame = append(frame, payload...)
	if _, err := v.in.Write(frame); err != nil {
		return nil, v.deadErr(op, err)
	}
	var hdr [8]byte
	if _, err := io.ReadFull(v.out, hdr[:]); err != nil {
		return nil, v.deadErr(op, err)
	}
	n := binary.LittleEndian.Uint32(hdr[:4])
	if n < 4 || n > 1<<30 {
		return nil, fmt.Errorf("volfs: bad reply length %d", n)
	}
	body := make([]byte, n-4)
	if _, err := io.ReadFull(v.out, body); err != nil {
		return nil, v.deadErr(op, err)
	}
	if e := int32(binary.LittleEndian.Uint32(hdr[4:])); e != 0 {
		r := &reader{b: body}
		msg := r.str16()
		if ioe := v.getIOErr(); ioe != nil && e == 5 {
			msg += ": " + ioe.Error()
		}
		return nil, &VolfsError{Errno: syscall.Errno(e), Op: opNames[op], Msg: msg}
	}
	return body, nil
}

// deadErr says how the helper ended: the pipe error alone ("broken pipe",
// EOF) names neither the signal nor what the helper last wrote.
func (v *Volfs) deadErr(op byte, err error) error {
	// Killed because its run's context ended: that, not the broken pipe the
	// kill left, is why the call failed (a merge past its deadline read as
	// "helper gone: write |1: broken pipe"). The cause stays in the chain.
	if cause := v.killedBy(); cause != nil && cause != errKilled {
		return fmt.Errorf("volfs %s: helper stopped by the host: %w (%v)", opNames[op], cause, err)
	}
	if why := v.exitReason(); why != "" {
		err = fmt.Errorf("%s (%w)", why, err)
	}
	if ioe := v.getIOErr(); ioe != nil {
		return fmt.Errorf("volfs %s: helper gone (%v) after image error: %w", opNames[op], err, ioe)
	}
	return fmt.Errorf("volfs %s: helper gone: %w", opNames[op], err)
}

// exitReason reaps the helper (waiting briefly: its pipes close as it exits)
// and describes its end, or returns "" while it still runs.
func (v *Volfs) exitReason() string {
	ch := make(chan error, 1)
	go func() { ch <- v.wait() }()
	var werr error
	select {
	case werr = <-ch:
	case <-time.After(2 * time.Second):
		return ""
	}
	why := "exited"
	if werr != nil {
		why = werr.Error() // "signal: killed", "exit status 1"
	}
	v.ioMu.Lock()
	killed := v.killed
	v.ioMu.Unlock()
	if killed != nil {
		why += " by the host: " + killed.Error()
	}
	if s := v.stderr.String(); s != "" {
		why += "; stderr: " + strconv.Quote(s)
	}
	return why
}

// wait reaps the helper once; every caller sees the same result.
func (v *Volfs) wait() error {
	v.waitOnce.Do(func() { v.waitErr = v.cmd.Wait() })
	return v.waitErr
}

// killedBy is why the host killed the helper, or nil if it did not.
func (v *Volfs) killedBy() error {
	v.ioMu.Lock()
	defer v.ioMu.Unlock()
	return v.killed
}

// errKilled is the reason a Kill call records.
var errKilled = errors.New("Kill")

// markKilled records why the host is about to kill the helper, unless it has
// already exited on its own: a crash the caller then cancels over must still
// read as the crash.
func (v *Volfs) markKilled(why error) {
	var si unix.Siginfo
	err := unix.Waitid(unix.P_PID, v.cmd.Process.Pid, &si, unix.WEXITED|unix.WNOHANG|unix.WNOWAIT, nil)
	if err != nil || si.Signo != 0 { // reaped (ECHILD), or a zombie (SIGCHLD)
		return
	}
	v.ioMu.Lock()
	if v.killed == nil {
		v.killed = why
	}
	v.ioMu.Unlock()
}

// Kill stops the helper without flushing.
func (v *Volfs) Kill() {
	v.markKilled(errKilled)
	_ = v.cmd.Process.Kill()
	_ = v.in.Close()
	_ = v.sock.Close()
	_ = v.wait()
}

// Close flushes (when RW) and stops the helper.
func (v *Volfs) Close() error {
	_, err := v.call(opClose, nil)
	_ = v.in.Close()
	done := make(chan error, 1)
	go func() { done <- v.wait() }()
	select {
	case werr := <-done:
		if err == nil && werr != nil {
			err = werr
		}
	case <-time.After(10 * time.Second):
		_ = v.cmd.Process.Kill()
		<-done
	}
	_ = v.sock.Close()
	if err == nil {
		err = v.getIOErr()
	}
	return err
}

func putStr(b []byte, s string) []byte {
	b = binary.LittleEndian.AppendUint16(b, uint16(len(s)))
	return append(b, s...)
}

func putAttrs(b []byte, a Attrs) []byte {
	le := binary.LittleEndian
	b = le.AppendUint32(b, a.Mode)
	b = le.AppendUint32(b, a.UID)
	b = le.AppendUint32(b, a.GID)
	b = le.AppendUint64(b, uint64(a.AtimeNs))
	b = le.AppendUint64(b, uint64(a.MtimeNs))
	b = le.AppendUint64(b, uint64(a.CtimeNs))
	return b
}

func decodeEntry(resp []byte) (*Entry, error) {
	r := &reader{b: resp}
	e := readEntry(r)
	if r.err {
		return nil, errors.New("volfs: malformed entry")
	}
	return &e, nil
}

func checkPath(p string) error {
	if len(p) > 4096 {
		return &VolfsError{Errno: syscall.ENAMETOOLONG, Op: "path", Msg: "path too long"}
	}
	return nil
}

// Stat resolves path (never following symlinks) and returns its entry.
func (v *Volfs) Stat(path string) (*Entry, error) {
	if err := checkPath(path); err != nil {
		return nil, err
	}
	resp, err := v.call(opStat, putStr(nil, path))
	if err != nil {
		return nil, err
	}
	return decodeEntry(resp)
}

// IGetN reads many inodes; unallocated ones come back nil. An inode named
// more than once (a directory's hard links of one file) is read once
// (igetOnce).
func (v *Volfs) IGetN(inos []uint32) ([]*Entry, error) {
	return igetOnce(inos, v.igetN)
}

// igetOnce answers inos with get, asking it for each inode once: pt-volfs
// writes an inode's whole extent list into the reply every time the request
// names it, so a directory of 65k links to one 25k-extent file was a 39 GB
// reply for one 600 KB list. Every link gets an Entry of its own (the caller
// sets its Path); they share the one extent list, which nothing writes to
// after the decode.
func igetOnce(inos []uint32, get func([]uint32) ([]*Entry, error)) ([]*Entry, error) {
	pos := make(map[uint32]int, len(inos))
	uniq := make([]uint32, 0, len(inos))
	for _, i := range inos {
		if _, ok := pos[i]; !ok {
			pos[i] = len(uniq)
			uniq = append(uniq, i)
		}
	}
	if len(uniq) == len(inos) {
		return get(inos)
	}
	got, err := get(uniq)
	if err != nil {
		return nil, err
	}
	if len(got) != len(uniq) {
		return nil, errors.New("volfs: malformed IGETN reply")
	}
	used := make([]bool, len(uniq))
	out := make([]*Entry, len(inos))
	for k, i := range inos {
		j := pos[i]
		e := got[j]
		if e == nil {
			continue
		}
		if !used[j] {
			used[j], out[k] = true, e
			continue
		}
		c := *e
		out[k] = &c
	}
	return out, nil
}

// igetN is the IGETN call itself, in batches the helper takes.
func (v *Volfs) igetN(inos []uint32) ([]*Entry, error) {
	out := make([]*Entry, 0, len(inos))
	for len(inos) > 0 {
		n := min(len(inos), 65536)
		b := binary.LittleEndian.AppendUint32(nil, uint32(n))
		for _, i := range inos[:n] {
			b = binary.LittleEndian.AppendUint32(b, i)
		}
		resp, err := v.call(opIGetN, b)
		if err != nil {
			return nil, err
		}
		r := &reader{b: resp}
		cnt := r.u32()
		for i := uint32(0); i < cnt && !r.err; i++ {
			if r.u32() != 0 {
				out = append(out, nil)
				continue
			}
			e := readEntry(r)
			out = append(out, &e)
		}
		if r.err || int(cnt) != n {
			return nil, errors.New("volfs: malformed IGETN reply")
		}
		inos = inos[n:]
	}
	return out, nil
}

// ReadDir lists a directory by inode ("." and ".." excluded).
func (v *Volfs) ReadDir(ino uint32) ([]DirEnt, error) {
	resp, err := v.call(opReadDir, binary.LittleEndian.AppendUint32(nil, ino))
	if err != nil {
		return nil, err
	}
	r := &reader{b: resp}
	n := r.u32()
	if n > uint32(len(resp)) {
		return nil, errors.New("volfs: malformed READDIR reply")
	}
	out := make([]DirEnt, 0, n)
	for i := uint32(0); i < n; i++ {
		ino := r.u32()
		ft := r.u8()
		name := r.str16()
		// The helper drops these too; this is the second fence. A guest can
		// write any bytes into a dirent, and an index path built from one of
		// these would name a place outside its directory.
		if !ValidName(name) {
			continue
		}
		out = append(out, DirEnt{Ino: ino, FT: ft, Name: name})
	}
	if r.err {
		return nil, errors.New("volfs: malformed READDIR reply")
	}
	return out, nil
}

// Lookup resolves path to an inode number.
func (v *Volfs) Lookup(path string) (uint32, error) {
	resp, err := v.call(opLookup, putStr(nil, path))
	if err != nil {
		return 0, err
	}
	if len(resp) < 4 {
		return 0, errors.New("volfs: short LOOKUP reply")
	}
	return binary.LittleEndian.Uint32(resp), nil
}

// Geometry returns the inode table layout.
func (v *Volfs) Geometry() (Geometry, error) {
	resp, err := v.call(opGeometry, nil)
	if err != nil {
		return Geometry{}, err
	}
	r := &reader{b: resp}
	g := Geometry{BlockSize: r.u32(), InodesPerGroup: r.u32(), InodeSize: r.u32(), ItableBlocks: r.u32()}
	n := r.u32()
	if n > uint32(len(resp)/8+1) {
		return Geometry{}, errors.New("volfs: malformed GEOMETRY reply")
	}
	g.ItableLoc = make([]uint64, n)
	for i := range g.ItableLoc {
		g.ItableLoc[i] = r.u64()
	}
	if r.err {
		return Geometry{}, errors.New("volfs: malformed GEOMETRY reply")
	}
	return g, nil
}

// Mkdir creates one directory (the parent must exist).
func (v *Volfs) Mkdir(path string, a Attrs) (*Entry, error) {
	resp, err := v.call(opMkdir, putAttrs(putStr(nil, path), a))
	if err != nil {
		return nil, err
	}
	return decodeEntry(resp)
}

// Create makes a regular file of size bytes with the given block runs
// allocated (data uninitialised: the caller writes every allocated byte).
func (v *Volfs) Create(path string, a Attrs, size uint64, runs []AllocRun) (*Entry, error) {
	b := putAttrs(putStr(nil, path), a)
	b = binary.LittleEndian.AppendUint64(b, size)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(runs)))
	for _, r := range runs {
		b = binary.LittleEndian.AppendUint64(b, r.LBlk)
		b = binary.LittleEndian.AppendUint64(b, r.NBlk)
		b = binary.LittleEndian.AppendUint32(b, r.Phase)
	}
	resp, err := v.call(opCreate, b)
	if err != nil {
		return nil, err
	}
	return decodeEntry(resp)
}

// Symlink creates a symlink.
func (v *Volfs) Symlink(path, target string, a Attrs) (*Entry, error) {
	resp, err := v.call(opSymlink, putAttrs(putStr(putStr(nil, path), target), a))
	if err != nil {
		return nil, err
	}
	return decodeEntry(resp)
}

// Mknod creates a fifo, socket or device node (a.Mode carries the type).
func (v *Volfs) Mknod(path string, a Attrs) (*Entry, error) {
	resp, err := v.call(opMknod, putAttrs(putStr(nil, path), a))
	if err != nil {
		return nil, err
	}
	return decodeEntry(resp)
}

// SetAttr sets permissions, owner and times, and the xattrs when setXattrs.
func (v *Volfs) SetAttr(path string, a Attrs, setXattrs bool, xattrs []byte) (*Entry, error) {
	b := putAttrs(putStr(nil, path), a)
	if setXattrs {
		b = append(b, 1)
	} else {
		b = append(b, 0)
	}
	b = binary.LittleEndian.AppendUint32(b, uint32(len(xattrs)))
	b = append(b, xattrs...)
	resp, err := v.call(opSetAttr, b)
	if err != nil {
		return nil, err
	}
	return decodeEntry(resp)
}

// Remove unlinks path; a non-empty dir needs recursive.
func (v *Volfs) Remove(path string, recursive bool) error {
	b := putStr(nil, path)
	if recursive {
		b = append(b, 1)
	} else {
		b = append(b, 0)
	}
	_, err := v.call(opRemove, b)
	return err
}

// Rename moves src to dst (dst must not exist).
func (v *Volfs) Rename(src, dst string) error {
	_, err := v.call(opRename, putStr(putStr(nil, src), dst))
	return err
}

// StatFS reports usage.
func (v *Volfs) StatFS() (StatFS, error) {
	resp, err := v.call(opStatFS, nil)
	if err != nil {
		return StatFS{}, err
	}
	r := &reader{b: resp}
	s := StatFS{Blocks: r.u64(), FreeBlocks: r.u64(), Overhead: r.u64(), Inodes: r.u64(), FreeInodes: r.u64(), FirstIno: r.u32(), BlockSize: r.u32()}
	if r.err {
		return StatFS{}, errors.New("volfs: malformed STATFS reply")
	}
	return s, nil
}

// Flush writes the superblock, descriptors and bitmaps into the image.
func (v *Volfs) Flush() error {
	_, err := v.call(opFlush, nil)
	return err
}

// Fsck runs the check-only pass on the open image.
func (v *Volfs) Fsck() error {
	_, err := v.call(opFsck, nil)
	return err
}

// encodeReplayMark is REPLAY's payload asking for marks (from may be nil).
func encodeReplayMark(from *JournalMark) []byte {
	if from == nil {
		return []byte{0}
	}
	b := make([]byte, 0, 1+16+12+12*len(from.Carry))
	b = append(b, 1)
	b = append(b, from.UUID[:]...)
	b = binary.LittleEndian.AppendUint32(b, from.Seq)
	b = binary.LittleEndian.AppendUint32(b, from.Block)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(from.Carry)))
	for _, c := range from.Carry {
		b = binary.LittleEndian.AppendUint64(b, c.Block)
		b = binary.LittleEndian.AppendUint32(b, c.Seq)
	}
	return b
}

// decodeReplayOutcome reads REPLAY's reply past its count.
func decodeReplayOutcome(b []byte) (*ReplayOutcome, error) {
	r := &reader{b: b}
	flags := r.take(1)
	out := &ReplayOutcome{TailSeq: r.u32(), EndSeq: r.u32()}
	if r.err || len(flags) != 1 {
		return nil, errors.New("volfs: short REPLAY mark")
	}
	out.FromMark = flags[0]&1 != 0
	if flags[0]&2 != 0 {
		mk := &JournalMark{}
		copy(mk.UUID[:], r.take(16))
		mk.Seq, mk.Block = r.u32(), r.u32()
		n := r.u32()
		if r.err || uint64(n)*12 > uint64(len(r.b)) {
			return nil, errors.New("volfs: bad REPLAY mark")
		}
		mk.Carry = make([]JournalCarry, n)
		for i := range mk.Carry {
			mk.Carry[i] = JournalCarry{Block: r.u64(), Seq: r.u32()}
		}
		out.Next = mk
	}
	m := r.u32()
	if r.err || uint64(m)*8 != uint64(len(r.b)) {
		return nil, errors.New("volfs: bad REPLAY carry")
	}
	out.Eligible = make([]uint64, m)
	for i := range out.Eligible {
		out.Eligible[i] = r.u64()
	}
	if r.err {
		return nil, errors.New("volfs: short REPLAY carry")
	}
	return out, nil
}
