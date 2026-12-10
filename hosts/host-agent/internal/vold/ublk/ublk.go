//go:build linux

// Package ublk is a small pure-Go ublk server (no cgo, no liburing) written
// against the kernel 6.8 UAPI (include/uapi/linux/ublk_cmd.h).
//
//   - Ioctl-encoded opcodes only. Ubuntu 6.8 builds with
//     CONFIG_BLKDEV_UBLK_LEGACY_OPCODES off, so the legacy opcodes fail.
//   - Classic data path: the kernel copies bio pages to and from a per-tag
//     buffer handed over in FETCH and COMMIT_AND_FETCH.
//   - One goroutine per queue, locked to its OS thread for its whole life. The
//     kernel rejects uring_cmds for a queue from any task but the one that
//     sent the first FETCH_REQ.
//   - Requests run on worker goroutines. Finished tags go back to the queue
//     thread through an eventfd READ that sits in the same ring.
//   - UBLK_F_USER_RECOVERY with REISSUE: when the server dies the disk is
//     quiesced (IO blocks, nothing fails) and Recover re-attaches a new server.
//     Reissued requests run again, so handlers must be idempotent.
package ublk

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold/uring"
)

const (
	cmdGetDevInfo   = 0x02
	cmdAddDev       = 0x04
	cmdDelDev       = 0x05
	cmdStartDev     = 0x06
	cmdStopDev      = 0x07
	cmdSetParams    = 0x08
	cmdStartRecover = 0x10
	cmdEndRecover   = 0x11
	cmdGetFeatures  = 0x13

	ioFetchReq       = 0x20
	ioCommitFetchReq = 0x21

	ioResOK    = 0
	ioResAbort = -int32(syscall.ENODEV)

	maxQueueDepth = 4096
	descSize      = 24

	FUserRecovery        = 1 << 3
	FUserRecoveryReissue = 1 << 4
	FCmdIoctlEncode      = 1 << 6

	OpRead        = 0
	OpWrite       = 1
	OpFlush       = 2
	OpDiscard     = 3
	OpWriteSame   = 4
	OpWriteZeroes = 5

	// FlagFUA is UBLK_IO_F_FUA in Request.Flags (op_flags >> 8): the write
	// must be durable before it completes. The kernel sends it only to a
	// device that advertises FUA; without it, it follows the write with a
	// FLUSH instead.
	FlagFUA = 1 << 5

	attrReadOnly      = 1 << 0
	attrVolatileCache = 1 << 2
	attrFUA           = 1 << 3

	paramBasic   = 1 << 0
	paramDiscard = 1 << 1

	StateDead     = 0
	StateLive     = 1
	StateQuiesced = 2
)

// ErrNoDevice is returned when a device id does not exist.
var ErrNoDevice = errors.New("ublk: no such device")

func ioc(dir, nr, size uint32) uint32 { return dir<<30 | size<<16 | uint32('u')<<8 | nr }
func iowrCtrl(nr uint32) uint32       { return ioc(3, nr, 32) }
func iorCtrl(nr uint32) uint32        { return ioc(2, nr, 32) }
func iowrIO(nr uint32) uint32         { return ioc(3, nr, 16) }

type ctrlCmd struct {
	DevID      uint32
	QueueID    uint16
	Len        uint16
	Addr       uint64
	Data       uint64
	DevPathLen uint16
	Pad        uint16
	Reserved   uint32
}

// DevInfo mirrors struct ublksrv_ctrl_dev_info (64 bytes).
type DevInfo struct {
	NrHwQueues    uint16
	QueueDepth    uint16
	State         uint16
	Pad0          uint16
	MaxIOBufBytes uint32
	DevID         uint32
	SrvPid        int32
	Pad1          uint32
	Flags         uint64
	SrvFlags      uint64
	OwnerUID      uint32
	OwnerGID      uint32
	Reserved1     uint64
	Reserved2     uint64
}

type paramBasicT struct {
	Attrs            uint32
	LogicalBsShift   uint8
	PhysicalBsShift  uint8
	IOOptShift       uint8
	IOMinShift       uint8
	MaxSectors       uint32
	ChunkSectors     uint32
	DevSectors       uint64
	VirtBoundaryMask uint64
}

type paramDiscardT struct {
	DiscardAlignment      uint32
	DiscardGranularity    uint32
	MaxDiscardSectors     uint32
	MaxWriteZeroesSectors uint32
	MaxDiscardSegments    uint16
	Reserved0             uint16
}

type params struct {
	Len     uint32
	Types   uint32
	Basic   paramBasicT
	Discard paramDiscardT
	_       [52]byte // devt, zoned and tail padding: sizeof == 112
}

type ioCmd struct {
	QID    uint16
	Tag    uint16
	Result int32
	Addr   uint64
}

// Request is one block request handed to the handler.
type Request struct {
	Ctx   context.Context // cancelled when the device stops
	Op    uint8
	Flags uint32
	Off   int64
	Len   int
	Buf   []byte // Len bytes: the data for a write, to be filled for a read
	Queue int
	Tag   int
}

// Handler serves one request and returns the bytes done (>=0) or -errno.
type Handler func(r *Request) int32

// Config describes a new device.
type Config struct {
	DevID    int // -1 lets the kernel pick
	Queues   int
	Depth    int
	MaxIO    int // bytes per request (max_io_buf_bytes)
	Size     int64
	ReadOnly bool
	Recovery bool
}

// Device is a live ublk device served by this process.
type Device struct {
	ID     int
	cfg    Config
	ctrl   *ctrl
	cdev   *os.File
	h      Handler
	queues []*queue
	wg     sync.WaitGroup
	ctx    context.Context
	cancel context.CancelFunc
	Ready  time.Duration // time to START_DEV or END_USER_RECOVERY

	// ctl sends a control command for this device; nil is d.ctrl.cmd. A
	// test swaps it to model a STOP_DEV the kernel never finishes.
	ctl func(op uint32, h ctrlCmd) error
}

func (d *Device) ctlCmd(op uint32, h ctrlCmd) error {
	if d.ctl != nil {
		return d.ctl(op, h)
	}
	return d.ctrl.cmd(op, h)
}

type ctrl struct {
	f    *os.File
	ring *uring.Ring
	mu   sync.Mutex
}

func openCtrl() (*ctrl, error) {
	f, err := os.OpenFile("/dev/ublk-control", os.O_RDWR, 0)
	if err != nil {
		return nil, err
	}
	r, err := uring.New(8, uring.SetupSQE128)
	if err != nil {
		f.Close()
		return nil, err
	}
	return &ctrl{f: f, ring: r}, nil
}

func (c *ctrl) close() { c.ring.Close(); c.f.Close() }

func (c *ctrl) cmd(op uint32, h ctrlCmd) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	sqe := c.ring.GetSQE()
	if sqe == nil {
		return fmt.Errorf("ublk control ring full")
	}
	sqe.SetOpcode(uring.OpURingCmd)
	sqe.SetFd(int32(c.f.Fd()))
	sqe.SetCmdOp(op)
	sqe.SetUserData(uint64(op))
	*(*ctrlCmd)(sqe.CmdPtr()) = h
	if _, err := c.ring.Submit(1); err != nil {
		return err
	}
	for {
		cqe, ok := c.ring.Peek()
		if !ok {
			if _, err := c.ring.Submit(1); err != nil {
				return err
			}
			continue
		}
		if cqe.Res < 0 {
			return syscall.Errno(-cqe.Res)
		}
		return nil
	}
}

// Available reports whether the ublk driver is loaded.
func Available() bool {
	_, err := os.Stat("/dev/ublk-control")
	return err == nil
}

// GetInfo reads a device's info. A missing device returns ErrNoDevice.
func GetInfo(id int) (DevInfo, error) {
	c, err := openCtrl()
	if err != nil {
		return DevInfo{}, err
	}
	defer c.close()
	return c.getInfo(id)
}

func (c *ctrl) getInfo(id int) (DevInfo, error) {
	var info DevInfo
	err := c.cmd(iorCtrl(cmdGetDevInfo), ctrlCmd{DevID: uint32(id), QueueID: 0xffff, Len: 64, Addr: uint64(uintptr(unsafe.Pointer(&info)))})
	runtime.KeepAlive(&info)
	if errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.ENOENT) {
		return info, ErrNoDevice
	}
	return info, err
}

// Delete stops and deletes a device, including an orphaned quiesced one.
func Delete(id int) error {
	c, err := openCtrl()
	if err != nil {
		return err
	}
	defer c.close()
	_ = c.cmd(iowrCtrl(cmdStopDev), ctrlCmd{DevID: uint32(id), QueueID: 0xffff})
	err = c.cmd(iowrCtrl(cmdDelDev), ctrlCmd{DevID: uint32(id), QueueID: 0xffff})
	if errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.ENOENT) {
		return nil
	}
	return err
}

// ErrDeleteTimeout is returned by DeleteWithin when the kernel has not
// finished deleting the device in time.
var ErrDeleteTimeout = errors.New("ublk: delete did not finish in time")

// deleteDev is Delete; a test swaps it for one that blocks.
var deleteDev = Delete

// DeleteWithin is Delete bounded by d. DEL_DEV waits in the kernel until every
// reference to the device is gone (an open /dev/ublkcN or /dev/ublkbN
// anywhere on the host), which can be never. On timeout the call is left
// to finish on its own and ErrDeleteTimeout is returned, so the caller can
// move on to a fresh device id instead of waiting with it.
func DeleteWithin(id int, d time.Duration) error {
	// Read the (test-swappable) deleteDev indirection once, in the caller's
	// goroutine, and close over that local. On timeout the spawned goroutine is
	// deliberately left running; reading the package global inside it instead
	// would race a test that reassigns deleteDev after the timeout returns.
	del := deleteDev
	done := make(chan error, 1)
	go func() { done <- del(id) }()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case err := <-done:
		return err
	case <-t.C:
		return fmt.Errorf("dev %d: %w", id, ErrDeleteTimeout)
	}
}

// StopDev sends STOP_DEV alone. On a recovery device that no server serves
// (QUIESCED) the kernel aborts the requests it holds with EIO before it
// deletes the disk (ublk_unquiesce_dev sets force_abort), which is what
// frees an opener stuck on them. It is idempotent: a stopped device answers
// at once.
func StopDev(id int) error {
	c, err := openCtrl()
	if err != nil {
		return err
	}
	defer c.close()
	err = c.cmd(iowrCtrl(cmdStopDev), ctrlCmd{DevID: uint32(id), QueueID: 0xffff})
	if errors.Is(err, syscall.ENODEV) || errors.Is(err, syscall.ENOENT) {
		return ErrNoDevice
	}
	return err
}

// GetInfoWithin is GetInfo bounded by d.
func GetInfoWithin(id int, d time.Duration) (DevInfo, error) {
	type res struct {
		info DevInfo
		err  error
	}
	done := make(chan res, 1)
	go func() { i, err := GetInfo(id); done <- res{i, err} }()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case r := <-done:
		return r.info, r.err
	case <-t.C:
		return DevInfo{}, fmt.Errorf("dev %d: GET_DEV_INFO did not answer within %s", id, d)
	}
}

// Create adds a new device, serves it with h, and returns once the block
// device is live.
func Create(cfg Config, h Handler) (*Device, error) {
	if cfg.Queues <= 0 {
		cfg.Queues = 1
	}
	if cfg.Depth <= 0 {
		cfg.Depth = 64
	}
	if cfg.MaxIO <= 0 {
		cfg.MaxIO = 512 << 10
	}
	c, err := openCtrl()
	if err != nil {
		return nil, fmt.Errorf("open ublk-control (is ublk_drv loaded?): %w", err)
	}
	flags := uint64(FCmdIoctlEncode)
	if cfg.Recovery {
		flags |= FUserRecovery | FUserRecoveryReissue
	}
	devID := ^uint32(0)
	if cfg.DevID >= 0 {
		devID = uint32(cfg.DevID)
	}
	info := DevInfo{NrHwQueues: uint16(cfg.Queues), QueueDepth: uint16(cfg.Depth), MaxIOBufBytes: uint32(cfg.MaxIO), DevID: devID, SrvPid: -1, Flags: flags}
	if err := c.cmd(iowrCtrl(cmdAddDev), ctrlCmd{DevID: devID, QueueID: 0xffff, Len: 64, Addr: uint64(uintptr(unsafe.Pointer(&info)))}); err != nil {
		c.close()
		if errors.Is(err, syscall.EACCES) {
			// The kernel's answer once the host holds ublks_max devices.
			if n, lerr := Limit(); lerr == nil {
				return nil, fmt.Errorf("ADD_DEV: host is at its ublk device limit (%d): %w", n, err)
			}
		}
		return nil, fmt.Errorf("ADD_DEV: %w", err)
	}
	runtime.KeepAlive(&info)
	d := &Device{ID: int(info.DevID), cfg: cfg, ctrl: c, h: h}
	d.cfg.Queues = int(info.NrHwQueues)
	d.cfg.MaxIO = int(info.MaxIOBufBytes)
	d.cfg.Depth = int(info.QueueDepth)

	attrs := uint32(attrVolatileCache)
	if cfg.ReadOnly {
		attrs |= attrReadOnly
	} else {
		attrs |= attrFUA
	}
	p := params{Len: uint32(unsafe.Sizeof(params{})), Types: paramBasic}
	p.Basic = paramBasicT{Attrs: attrs, LogicalBsShift: 9, PhysicalBsShift: 12, IOOptShift: 12, IOMinShift: 9,
		MaxSectors: uint32(d.cfg.MaxIO >> 9), DevSectors: uint64(cfg.Size >> 9)}
	if !cfg.ReadOnly {
		p.Types |= paramDiscard
		p.Discard = paramDiscardT{DiscardGranularity: 4096, MaxDiscardSectors: ^uint32(0) >> 9, MaxWriteZeroesSectors: ^uint32(0) >> 9, MaxDiscardSegments: 1}
	}
	if err := c.cmd(iowrCtrl(cmdSetParams), ctrlCmd{DevID: uint32(d.ID), QueueID: 0xffff, Len: uint16(p.Len), Addr: uint64(uintptr(unsafe.Pointer(&p)))}); err != nil {
		_ = c.cmd(iowrCtrl(cmdDelDev), ctrlCmd{DevID: uint32(d.ID), QueueID: 0xffff})
		c.close()
		return nil, fmt.Errorf("SET_PARAMS: %w", err)
	}
	runtime.KeepAlive(&p)
	t0 := time.Now()
	if err := d.attach(false); err != nil {
		d.abort()
		_ = c.cmd(iowrCtrl(cmdStopDev), ctrlCmd{DevID: uint32(d.ID), QueueID: 0xffff})
		_ = c.cmd(iowrCtrl(cmdDelDev), ctrlCmd{DevID: uint32(d.ID), QueueID: 0xffff})
		c.close()
		return nil, err
	}
	d.Ready = time.Since(t0)
	return d, nil
}

// ErrNotQuiesced is returned by Recover when the device is still served by
// its previous server (or not yet quiesced by the kernel) when the wait ends.
var ErrNotQuiesced = errors.New("ublk: device not quiesced")

// ErrDeviceDead is returned by Recover for a device the kernel has stopped:
// it cannot be recovered.
var ErrDeviceDead = errors.New("ublk: device is dead")

// Recover re-attaches this process to a device whose previous server died.
// The device must have been created with Recovery. The kernel quiesces it only
// once the previous server is gone, which under load can take minutes: a
// daemon killed while its threads sit in uninterruptible I/O exits only when
// that I/O ends. START_USER_RECOVERY then answers EBUSY until the old char
// device is released. Both are polled until wait runs out.
func Recover(id int, h Handler, wait time.Duration) (*Device, error) {
	c, err := openCtrl()
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(wait)
	info, err := awaitQuiesced(id, c.getInfo, pidAlive, deadline)
	if err != nil {
		c.close()
		return nil, err
	}
	d := &Device{ID: id, ctrl: c, h: h, cfg: Config{DevID: id, Queues: int(info.NrHwQueues), Depth: int(info.QueueDepth), MaxIO: int(info.MaxIOBufBytes), Recovery: true}}
	t0 := time.Now()
	for {
		err = c.cmd(iowrCtrl(cmdStartRecover), ctrlCmd{DevID: uint32(id), QueueID: 0xffff})
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EBUSY) || time.Now().After(deadline) {
			c.close()
			return nil, fmt.Errorf("START_USER_RECOVERY: %w", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := d.attach(true); err != nil {
		d.abort()
		c.close()
		return nil, err
	}
	d.Ready = time.Since(t0)
	return d, nil
}

// recoverPoll spaces the polls of awaitQuiesced; recoverLogEvery spaces its
// progress lines. (Variables for tests.)
var (
	recoverPoll     = 20 * time.Millisecond
	recoverLogEvery = 10 * time.Second
)

// awaitQuiesced polls a device until the kernel reports it QUIESCED, it is
// DEAD, or deadline passes. The previous server's pid (SrvPid) says whether
// that server is still exiting; a LIVE device whose server is still there is
// waited for, not given up on.
func awaitQuiesced(id int, get func(int) (DevInfo, error), alive func(int32) bool, deadline time.Time) (DevInfo, error) {
	start, nextLog := time.Now(), time.Now().Add(recoverLogEvery)
	for {
		info, err := get(id)
		if err != nil {
			return info, err
		}
		switch {
		case info.State == StateQuiesced:
			return info, nil
		case info.State == StateDead:
			return info, fmt.Errorf("ublk device %d: %w", id, ErrDeviceDead)
		}
		now := time.Now()
		if now.After(deadline) {
			return info, fmt.Errorf("ublk device %d state=%d after %s, previous server pid %d %s: %w",
				id, info.State, now.Sub(start).Round(time.Millisecond), info.SrvPid, srvLiveness(alive, info.SrvPid), ErrNotQuiesced)
		}
		if now.After(nextLog) {
			log.Printf("[ublk] dev %d: waiting %s for it to quiesce (state=%d, previous server pid %d %s)",
				id, now.Sub(start).Round(time.Second), info.State, info.SrvPid, srvLiveness(alive, info.SrvPid))
			nextLog = now.Add(recoverLogEvery)
		}
		time.Sleep(recoverPoll)
	}
}

func srvLiveness(alive func(int32) bool, pid int32) string {
	if alive(pid) {
		return "still running"
	}
	return "gone"
}

// pidAlive reports whether a process exists (a zombie counts: its threads may
// still hold the device).
func pidAlive(pid int32) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(int(pid), 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func (d *Device) attach(recovery bool) error {
	d.ctx, d.cancel = context.WithCancel(context.Background())
	path := fmt.Sprintf("/dev/ublkc%d", d.ID)
	var f *os.File
	var err error
	for i := 0; i < 1000; i++ { // udev can lag ADD_DEV by a few ms
		f, err = os.OpenFile(path, os.O_RDWR, 0)
		if err == nil {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if err != nil {
		return fmt.Errorf("open %s: %w", path, err)
	}
	d.cdev = f
	ready := make(chan error, d.cfg.Queues)
	for q := 0; q < d.cfg.Queues; q++ {
		qq := &queue{dev: d, id: q, depth: d.cfg.Depth, maxIO: d.cfg.MaxIO}
		d.queues = append(d.queues, qq)
		d.wg.Add(1)
		go qq.run(ready)
	}
	for q := 0; q < d.cfg.Queues; q++ {
		if err := <-ready; err != nil {
			return err
		}
	}
	op := iowrCtrl(cmdStartDev)
	if recovery {
		op = iowrCtrl(cmdEndRecover)
	}
	if err := d.ctrl.cmd(op, ctrlCmd{DevID: uint32(d.ID), QueueID: 0xffff, Data: uint64(os.Getpid())}); err != nil {
		return fmt.Errorf("START_DEV/END_USER_RECOVERY: %w", err)
	}
	return nil
}

// abort tears down a half-attached device's local state.
func (d *Device) abort() {
	if d.cancel != nil {
		d.cancel()
	}
	if d.cdev != nil {
		d.cdev.Close()
	}
}

// MajorMinor reads the block device's dev_t from sysfs.
func (d *Device) MajorMinor() (uint32, uint32, error) { return BlockDevT(d.ID) }

// BlockDevT reads /sys/block/ublkb<id>/dev ("MAJ:MIN").
func BlockDevT(id int) (uint32, uint32, error) {
	var b []byte
	var err error
	for i := 0; i < 500; i++ {
		b, err = os.ReadFile(fmt.Sprintf("/sys/block/ublkb%d/dev", id))
		if err == nil {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if err != nil {
		return 0, 0, err
	}
	maj, min, ok := strings.Cut(strings.TrimSpace(string(b)), ":")
	if !ok {
		return 0, 0, fmt.Errorf("ublkb%d: bad dev %q", id, b)
	}
	a, err1 := strconv.ParseUint(maj, 10, 32)
	c, err2 := strconv.ParseUint(min, 10, 32)
	if err1 != nil || err2 != nil {
		return 0, 0, fmt.Errorf("ublkb%d: bad dev %q", id, b)
	}
	return uint32(a), uint32(c), nil
}

// The bounds of Device.Stop. (Variables for tests.)
var (
	// stopGrace is how long STOP_DEV may wait for the requests in flight to
	// finish on their own once their context is cancelled. Past it, every
	// tag still held is failed with EIO, so the kernel's wait ends whatever
	// a handler is stuck on.
	stopGrace = 5 * time.Second
	// stopDevTimeout bounds STOP_DEV as a whole.
	stopDevTimeout = 30 * time.Second
	// queueExitWait bounds the wait for the queue threads to exit.
	queueExitWait = 15 * time.Second
	// delDevTimeout bounds DEL_DEV.
	delDevTimeout = 10 * time.Second
)

// ErrStopTimeout is returned by Stop when the kernel has not
// finished STOP_DEV in time. The command is left to finish on its own; the
// device still exists and its opener's I/O may still be held. The caller
// must not forget the device: vold's orphan reaper retries it.
var ErrStopTimeout = errors.New("ublk: STOP_DEV did not finish in time")

// Stop removes the device (STOP_DEV then DEL_DEV) and waits for the queues,
// never for good.
//
// On a recovery device (UBLK_F_USER_RECOVERY) the kernel's STOP_DEV of a
// LIVE device quiesces it and waits, uninterruptibly and without a bound,
// for every request this server has taken to be committed back
// (ublk_wait_tagset_rqs_idle, kernel 6.8). So the requests' context is
// cancelled FIRST: a handler waiting on it returns and its tag is
// committed. A tag still held after stopGrace is failed with EIO by the
// queue itself (the handler's late answer is dropped), so the wait ends
// whatever a handler is stuck on. Each control command has a deadline: a
// device whose STOP_DEV or DEL_DEV does not finish comes back as
// ErrStopTimeout or ErrDeleteTimeout, never as a caller that does not return
// (prod 51.158.248.126, 2026-10-30: a close hung in STOP_DEV, the device was
// abandoned after a daemon restart, and the Cloud Hypervisor holding it was
// stuck exiting for days, its io_uring fsync never answered).
func (d *Device) Stop() error {
	if d.cancel != nil {
		d.cancel()
	}
	h := ctrlCmd{DevID: uint32(d.ID), QueueID: 0xffff}
	stopped := make(chan error, 1)
	go func() { stopped <- d.ctlCmd(iowrCtrl(cmdStopDev), h) }()
	var err1 error
	select {
	case err1 = <-stopped:
	case <-time.After(stopGrace):
		if n := d.failPending(); n > 0 {
			log.Printf("[ublk] dev %d: STOP_DEV still waiting after %s: failed %d request(s) still held with EIO", d.ID, stopGrace, n)
		}
		select {
		case err1 = <-stopped:
		case <-time.After(max(stopDevTimeout-stopGrace, 0)):
			// The control ring belongs to the stuck command: it is not
			// closed under it. Nor is the char device: its queues still
			// commit what is answered.
			return fmt.Errorf("dev %d: %w", d.ID, ErrStopTimeout)
		}
	}
	done := make(chan struct{})
	go func() { d.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(queueExitWait):
		log.Printf("[ublk] dev %d: queues still running %s after STOP_DEV; closing the device anyway", d.ID, queueExitWait)
	}
	if d.cdev != nil {
		d.cdev.Close()
	}
	deleted := make(chan error, 1)
	go func() {
		deleted <- d.ctlCmd(iowrCtrl(cmdDelDev), h)
		// Closed by the command's goroutine: one that outlives the
		// deadline below still owns the ring.
		if d.ctrl != nil {
			d.ctrl.close()
		}
	}()
	var err2 error
	select {
	case err2 = <-deleted:
	case <-time.After(delDevTimeout):
		err2 = fmt.Errorf("dev %d: %w", d.ID, ErrDeleteTimeout)
	}
	if err1 != nil && !errors.Is(err1, syscall.ENODEV) {
		return err1
	}
	if errors.Is(err2, syscall.ENODEV) {
		return nil
	}
	return err2
}

// failPending fails every request the device's queues still hold with EIO.
func (d *Device) failPending() int {
	n := 0
	for _, q := range d.queues {
		n += q.failPending()
	}
	return n
}

type completion struct {
	tag int
	res int32
}

type workItem struct {
	req Request
	seq uint64
}

const workerIdleTimeout = 30 * time.Second

type queue struct {
	dev   *Device
	id    int
	depth int
	maxIO int

	ring  *uring.Ring
	descs []byte
	bufs  []byte
	efd   int
	ebuf  [8]byte

	mu       sync.Mutex
	done     []completion
	drainBuf []completion
	closed   bool
	wake     atomic.Bool
	inflight sync.WaitGroup
	// pending: the tags a handler holds, indexed by tag, each with the
	// sequence of its dispatch (0 = idle), so failPending can answer them
	// and a handler's late answer to a tag already failed is dropped.
	pending []uint64
	seq     uint64

	workCh chan workItem
	stopCh chan struct{}
}

const efdTag = ^uint64(0)

func (q *queue) buf(tag int) []byte { return q.bufs[tag*q.maxIO : (tag+1)*q.maxIO] }

func (q *queue) run(ready chan<- error) {
	defer q.dev.wg.Done()
	runtime.LockOSThread() // never unlocked: the thread dies with the goroutine
	var err error
	q.ring, err = uring.New(uint32(q.depth*2+4), uring.SetupSQE128)
	if err != nil {
		ready <- err
		return
	}
	defer q.ring.Close()
	pg := os.Getpagesize()
	sz := (q.depth*descSize + pg - 1) &^ (pg - 1)
	q.descs, err = syscall.Mmap(int(q.dev.cdev.Fd()), int64(q.id*maxQueueDepth*descSize), sz, syscall.PROT_READ, syscall.MAP_SHARED|syscall.MAP_POPULATE)
	if err != nil {
		ready <- fmt.Errorf("mmap descs q%d: %w", q.id, err)
		return
	}
	defer syscall.Munmap(q.descs)
	// Not populated: a tag's buffer costs memory only once a request of that
	// size has used it.
	q.bufs, err = syscall.Mmap(-1, 0, q.depth*q.maxIO, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_PRIVATE|syscall.MAP_ANONYMOUS)
	if err != nil {
		ready <- err
		return
	}
	efd, _, errno := syscall.Syscall(syscall.SYS_EVENTFD2, 0, syscall.O_CLOEXEC, 0)
	if errno != 0 {
		syscall.Munmap(q.bufs)
		ready <- errno
		return
	}
	q.efd = int(efd)
	q.done = make([]completion, 0, q.depth)
	q.drainBuf = make([]completion, 0, q.depth)
	q.pending = make([]uint64, q.depth)
	q.workCh = make(chan workItem)
	q.stopCh = make(chan struct{})
	defer func() {
		// Workers still running write into bufs and signal efd. Fence them
		// off before either goes away.
		q.mu.Lock()
		q.closed = true
		q.mu.Unlock()
		close(q.stopCh)
		q.inflight.Wait()
		syscall.Close(q.efd)
		syscall.Munmap(q.bufs)
	}()

	// Before the first FETCH: the kernel reads this thread's credentials
	// then, and a queue daemon without CAP_SYS_ADMIN keeps the host from
	// scanning the tenant's disk for partitions (partscan.go). Failing to
	// drop it only leaves the scan on, as it always was.
	if err := dropQueueThreadAdmin(); err != nil {
		log.Printf("[ublk] dev %d q%d: %v; the host will scan this disk for partitions", q.dev.ID, q.id, err)
	}
	for tag := 0; tag < q.depth; tag++ {
		q.prepIO(ioFetchReq, tag, 0)
	}
	q.armEventfd()
	if _, err := q.ring.Submit(0); err != nil {
		ready <- fmt.Errorf("submit FETCH q%d: %w", q.id, err)
		return
	}
	ready <- nil

	live := q.depth
	for live > 0 {
		// Submit, then sleep in poll(2) rather than in io_uring_enter (see
		// uring.Ring.WaitReady). The FETCH commands are always in flight, and
		// on kernel 6.8 an enter wait made every queue thread of every mounted
		// volume read as a task stalled on I/O: /proc/pressure/io sat at
		// 72-99 % with idle disks (prod 2026-10-28, 80 queue threads =
		// procs_blocked 80), and placement de-rates hosts by that number.
		if _, err := q.ring.Submit(0); err != nil {
			fmt.Fprintf(os.Stderr, "ublk dev%d q%d: submit: %v\n", q.dev.ID, q.id, err)
			return
		}
		if err := q.ring.WaitReady(); err != nil {
			fmt.Fprintf(os.Stderr, "ublk dev%d q%d: wait: %v\n", q.dev.ID, q.id, err)
			return
		}
		for {
			cqe, ok := q.ring.Peek()
			if !ok {
				break
			}
			if cqe.UserData == efdTag {
				q.drain()
				q.armEventfd()
				continue
			}
			tag := int(cqe.UserData)
			switch {
			case cqe.Res == ioResOK:
				q.dispatch(tag)
			case cqe.Res == ioResAbort:
				live--
			default:
				fmt.Fprintf(os.Stderr, "ublk dev%d q%d tag %d: cqe res %d\n", q.dev.ID, q.id, tag, cqe.Res)
				live--
			}
		}
	}
}

func (q *queue) prepIO(op uint32, tag int, res int32) {
	sqe := q.ring.GetSQE()
	for sqe == nil { // cannot happen with 2*depth+4 entries
		q.ring.Submit(0)
		sqe = q.ring.GetSQE()
	}
	sqe.SetOpcode(uring.OpURingCmd)
	sqe.SetFd(int32(q.dev.cdev.Fd()))
	sqe.SetCmdOp(iowrIO(op))
	sqe.SetUserData(uint64(tag))
	*(*ioCmd)(sqe.CmdPtr()) = ioCmd{QID: uint16(q.id), Tag: uint16(tag), Result: res, Addr: uint64(uintptr(unsafe.Pointer(&q.bufs[tag*q.maxIO])))}
}

func (q *queue) armEventfd() {
	sqe := q.ring.GetSQE()
	for sqe == nil {
		q.ring.Submit(0)
		sqe = q.ring.GetSQE()
	}
	sqe.SetOpcode(uring.OpRead)
	sqe.SetFd(int32(q.efd))
	sqe.SetAddr(uint64(uintptr(unsafe.Pointer(&q.ebuf[0]))))
	sqe.SetLen(8)
	sqe.SetOff(^uint64(0))
	sqe.SetUserData(efdTag)
}

func (q *queue) drain() {
	q.wake.Store(false)
	q.mu.Lock()
	done := q.done
	q.done = q.drainBuf[:0]
	q.mu.Unlock()
	for _, c := range done {
		q.prepIO(ioCommitFetchReq, c.tag, c.res)
	}
	q.drainBuf = done[:0]
}

// complete hands a request's answer to the queue thread. seq 0 answers a
// request no handler took; any other seq must still be the tag's dispatch,
// or the answer is late (failPending already answered the tag) and dropped.
func (q *queue) complete(tag int, res int32, seq uint64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	if seq != 0 {
		if tag < 0 || tag >= len(q.pending) || q.pending[tag] != seq {
			return
		}
		q.pending[tag] = 0
	}
	q.pushLocked(tag, res)
}

// pushLocked queues an answer and wakes the queue thread. Callers hold mu.
func (q *queue) pushLocked(tag int, res int32) {
	q.done = append(q.done, completion{tag, res})
	if !q.wake.Swap(true) && q.efd > 0 {
		one := [8]byte{1}
		syscall.Write(q.efd, one[:])
	}
}

// take records that a handler holds tag and returns the dispatch's sequence.
func (q *queue) take(tag int) uint64 {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.seq++
	if q.seq == 0 {
		q.seq = 1
	}
	q.pending[tag] = q.seq
	return q.seq
}

// failPending answers every tag a handler still holds with EIO, so a
// STOP_DEV waiting for the device's requests to finish is never held by a
// handler that does not return. The handlers' late answers are dropped.
func (q *queue) failPending() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return 0
	}
	n := 0
	for tag, seq := range q.pending {
		if seq == 0 {
			continue
		}
		q.pending[tag] = 0
		q.pushLocked(tag, -int32(syscall.EIO))
		n++
	}
	return n
}

func (q *queue) runItem(item workItem) {
	defer q.inflight.Done()
	q.complete(item.req.Tag, q.dev.h(&item.req), item.seq)
}

func (q *queue) worker(first workItem) {
	q.runItem(first)
	timer := time.NewTimer(workerIdleTimeout)
	defer timer.Stop()
	for {
		select {
		case item := <-q.workCh:
			if !timer.Stop() {
				select {
				case <-timer.C:
				default:
				}
			}
			q.runItem(item)
			timer.Reset(workerIdleTimeout)
		case <-q.stopCh:
			return
		case <-timer.C:
			return
		}
	}
}

func (q *queue) dispatch(tag int) {
	d := q.descs[tag*descSize:]
	opFlags := *(*uint32)(unsafe.Pointer(&d[0]))
	nr := *(*uint32)(unsafe.Pointer(&d[4]))
	start := *(*uint64)(unsafe.Pointer(&d[8]))
	item := workItem{
		req: Request{Ctx: q.dev.ctx, Op: uint8(opFlags & 0xff), Flags: opFlags >> 8, Off: int64(start) << 9, Len: int(nr) << 9, Queue: q.id, Tag: tag},
	}
	if item.req.Op == OpRead || item.req.Op == OpWrite {
		if item.req.Len > q.maxIO {
			q.complete(tag, -int32(syscall.EIO), 0)
			return
		}
		item.req.Buf = q.buf(tag)[:item.req.Len]
	}
	item.seq = q.take(tag)
	q.inflight.Add(1)
	select {
	case q.workCh <- item:
	default:
		go q.worker(item)
	}
}
