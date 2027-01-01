//go:build linux

// Package uring is a minimal io_uring wrapper: SQE128 rings, URING_CMD and
// plain READ submissions, blocking waits. Standard library only.
//
// A Ring is not goroutine-safe. ublk also requires every io_uring_enter for a
// queue ring to come from the same OS thread (the kernel pins the queue to the
// task that sent its first FETCH_REQ), so callers LockOSThread.
package uring

import (
	"fmt"
	"sync/atomic"
	"syscall"
	"unsafe"
)

const (
	sysSetup = 425
	sysEnter = 426

	SetupSQE128 = 1 << 10
	SetupCQE32  = 1 << 11

	enterGetEvents = 1 << 0

	offSQRing = 0
	offCQRing = 0x8000000
	offSQEs   = 0x10000000

	featSingleMmap = 1 << 0

	OpRead     = 22
	OpURingCmd = 46
)

type sqOffsets struct {
	Head, Tail, RingMask, RingEntries, Flags, Dropped, Array, Resv1 uint32
	UserAddr                                                        uint64
}

type cqOffsets struct {
	Head, Tail, RingMask, RingEntries, Overflow, Cqes, Flags, Resv1 uint32
	UserAddr                                                        uint64
}

type params struct {
	SqEntries, CqEntries, Flags, SqThreadCPU, SqThreadIdle, Features, WqFd uint32
	Resv                                                                   [3]uint32
	SqOff                                                                  sqOffsets
	CqOff                                                                  cqOffsets
}

// Ring is one io_uring instance.
type Ring struct {
	Fd      int
	sqeSize int
	cqeSize int

	sqRing, cqRing, sqesMem []byte

	sqHead, sqTail, sqMask *uint32
	sqArray                unsafe.Pointer
	sqEntries              uint32
	cqHead, cqTail, cqMask *uint32
	cqes                   unsafe.Pointer

	localTail uint32 // next SQE slot, not yet published
	published uint32 // tail published to the kernel but not yet submitted
}

func mmap(fd int, off int64, size int) ([]byte, error) {
	return syscall.Mmap(fd, off, size, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED|syscall.MAP_POPULATE)
}

// New sets up a ring with the given entries and setup flags.
func New(entries uint32, flags uint32) (*Ring, error) {
	var p params
	p.Flags = flags
	fd, _, errno := syscall.Syscall(sysSetup, uintptr(entries), uintptr(unsafe.Pointer(&p)), 0)
	if errno != 0 {
		return nil, fmt.Errorf("io_uring_setup: %w", errno)
	}
	r := &Ring{Fd: int(fd), sqeSize: 64, cqeSize: 16}
	if flags&SetupSQE128 != 0 {
		r.sqeSize = 128
	}
	if flags&SetupCQE32 != 0 {
		r.cqeSize = 32
	}
	sqSize := int(p.SqOff.Array + p.SqEntries*4)
	cqSize := int(p.CqOff.Cqes + p.CqEntries*uint32(r.cqeSize))
	var err error
	if p.Features&featSingleMmap != 0 {
		if cqSize > sqSize {
			sqSize = cqSize
		}
		if r.sqRing, err = mmap(r.Fd, offSQRing, sqSize); err != nil {
			syscall.Close(r.Fd)
			return nil, fmt.Errorf("mmap sq: %w", err)
		}
		r.cqRing = r.sqRing
	} else {
		if r.sqRing, err = mmap(r.Fd, offSQRing, sqSize); err != nil {
			syscall.Close(r.Fd)
			return nil, err
		}
		if r.cqRing, err = mmap(r.Fd, offCQRing, cqSize); err != nil {
			syscall.Munmap(r.sqRing)
			syscall.Close(r.Fd)
			return nil, err
		}
	}
	if r.sqesMem, err = mmap(r.Fd, offSQEs, int(p.SqEntries)*r.sqeSize); err != nil {
		r.Close()
		return nil, err
	}
	sq := unsafe.Pointer(&r.sqRing[0])
	cq := unsafe.Pointer(&r.cqRing[0])
	r.sqHead = (*uint32)(unsafe.Add(sq, p.SqOff.Head))
	r.sqTail = (*uint32)(unsafe.Add(sq, p.SqOff.Tail))
	r.sqMask = (*uint32)(unsafe.Add(sq, p.SqOff.RingMask))
	r.sqArray = unsafe.Add(sq, p.SqOff.Array)
	r.sqEntries = p.SqEntries
	r.cqHead = (*uint32)(unsafe.Add(cq, p.CqOff.Head))
	r.cqTail = (*uint32)(unsafe.Add(cq, p.CqOff.Tail))
	r.cqMask = (*uint32)(unsafe.Add(cq, p.CqOff.RingMask))
	r.cqes = unsafe.Add(cq, p.CqOff.Cqes)
	r.localTail = atomic.LoadUint32(r.sqTail)
	r.published = r.localTail
	return r, nil
}

// Close unmaps the rings and closes the fd.
func (r *Ring) Close() {
	if r.sqesMem != nil {
		syscall.Munmap(r.sqesMem)
		r.sqesMem = nil
	}
	if r.cqRing != nil && r.sqRing != nil && &r.cqRing[0] != &r.sqRing[0] {
		syscall.Munmap(r.cqRing)
	}
	r.cqRing = nil
	if r.sqRing != nil {
		syscall.Munmap(r.sqRing)
		r.sqRing = nil
	}
	syscall.Close(r.Fd)
}

// SQE is a raw submission entry (64 or 128 bytes).
type SQE []byte

func (s SQE) SetOpcode(op uint8)     { s[0] = op }
func (s SQE) SetFd(fd int32)         { *(*int32)(unsafe.Pointer(&s[4])) = fd }
func (s SQE) SetOff(v uint64)        { *(*uint64)(unsafe.Pointer(&s[8])) = v }
func (s SQE) SetCmdOp(v uint32)      { *(*uint32)(unsafe.Pointer(&s[8])) = v }
func (s SQE) SetAddr(v uint64)       { *(*uint64)(unsafe.Pointer(&s[16])) = v }
func (s SQE) SetLen(v uint32)        { *(*uint32)(unsafe.Pointer(&s[24])) = v }
func (s SQE) SetUserData(v uint64)   { *(*uint64)(unsafe.Pointer(&s[32])) = v }
func (s SQE) CmdPtr() unsafe.Pointer { return unsafe.Pointer(&s[48]) }

// GetSQE returns a zeroed SQE, or nil when the SQ is full.
func (r *Ring) GetSQE() SQE {
	head := atomic.LoadUint32(r.sqHead)
	if r.localTail-head >= r.sqEntries {
		return nil
	}
	idx := r.localTail & *r.sqMask
	*(*uint32)(unsafe.Add(r.sqArray, uintptr(idx)*4)) = idx
	s := SQE(r.sqesMem[int(idx)*r.sqeSize : int(idx+1)*r.sqeSize])
	clear(s)
	r.localTail++
	return s
}

// Submit publishes pending SQEs and enters the kernel, optionally waiting for
// waitNr completions. EINTR is retried.
func (r *Ring) Submit(waitNr uint32) (int, error) {
	atomic.StoreUint32(r.sqTail, r.localTail)
	toSubmit := r.localTail - r.published
	if toSubmit == 0 && waitNr == 0 {
		return 0, nil
	}
	flags := uintptr(0)
	if waitNr > 0 {
		flags |= enterGetEvents
	}
	for {
		n, _, errno := syscall.Syscall6(sysEnter, uintptr(r.Fd), uintptr(toSubmit), uintptr(waitNr), flags, 0, 0)
		if errno == syscall.EINTR {
			// Some submissions may have been consumed before the signal; the
			// kernel only reports the count on success, so re-read the head.
			consumed := atomic.LoadUint32(r.sqHead) - r.published
			r.published += consumed
			toSubmit = r.localTail - r.published
			if toSubmit == 0 && waitNr == 0 {
				return 0, nil
			}
			continue
		}
		if errno != 0 {
			return 0, fmt.Errorf("io_uring_enter: %w", errno)
		}
		r.published += uint32(n)
		return int(n), nil
	}
}

// CQE is a completion.
type CQE struct {
	UserData uint64
	Res      int32
	Flags    uint32
}

// Ready reports whether a completion is waiting.
func (r *Ring) Ready() bool {
	return atomic.LoadUint32(r.cqHead) != atomic.LoadUint32(r.cqTail)
}

type pollFd struct {
	fd      int32
	events  int16
	revents int16
}

const pollIn = 0x1

// WaitReady sleeps until a completion is waiting, in ppoll(2) on the ring fd
// instead of in io_uring_enter. Kernel 6.8 counts an io_uring_enter GETEVENTS
// wait as iowait whenever the ring has requests in flight (io_cqring_wait sets
// in_iowait on current_pending_io()), so a ring that always holds a
// long-lived request, as a ublk queue holds its FETCH commands, reads as a
// task stalled on I/O for its whole life. A poll sleep is a plain
// interruptible sleep. A completion that arrives as task_work wakes it (the
// ring has neither COOP_TASKRUN nor DEFER_TASKRUN, so task_work is added with
// TWA_SIGNAL), runs before the poll is restarted, and posts the CQE it sees.
func (r *Ring) WaitReady() error {
	fds := [1]pollFd{{fd: int32(r.Fd), events: pollIn}}
	for !r.Ready() {
		_, _, errno := syscall.Syscall6(syscall.SYS_PPOLL, uintptr(unsafe.Pointer(&fds[0])), 1, 0, 0, 0, 0)
		if errno == syscall.EINTR {
			continue
		}
		if errno != 0 {
			return fmt.Errorf("ppoll: %w", errno)
		}
		if fds[0].revents&pollIn != 0 && !r.Ready() {
			// Readable with nothing in the CQ ring: completions held in the
			// kernel's overflow list, which only an enter flushes. Rings here
			// are sized so the CQ cannot overflow; this keeps it from
			// spinning if one ever does.
			if _, err := r.Submit(1); err != nil {
				return err
			}
		}
	}
	return nil
}

// Peek returns the next completion, if any, and consumes it.
func (r *Ring) Peek() (CQE, bool) {
	head := atomic.LoadUint32(r.cqHead)
	tail := atomic.LoadUint32(r.cqTail)
	if head == tail {
		return CQE{}, false
	}
	p := unsafe.Add(r.cqes, uintptr(head&*r.cqMask)*uintptr(r.cqeSize))
	c := CQE{
		UserData: *(*uint64)(p),
		Res:      *(*int32)(unsafe.Add(p, 8)),
		Flags:    *(*uint32)(unsafe.Add(p, 12)),
	}
	atomic.StoreUint32(r.cqHead, head+1)
	return c, true
}
