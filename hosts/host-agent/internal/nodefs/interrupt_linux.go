package nodefs

import (
	"context"
	"runtime"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// wakeSignal ends a blocking call of the thread it is sent to (interruptible).
const wakeSignal = syscall.Signal(63)

// Go's handler has the kernel start an interrupted call again (SA_RESTART).
// Not for wakeSignal, which has no other use.
var wakeSignalEndsCalls = sync.OnceFunc(func() {
	var act struct {
		handler, flags, restorer uintptr
		mask                     uint64
	}
	size := unsafe.Sizeof(act.mask)
	if _, _, e := unix.RawSyscall6(unix.SYS_RT_SIGACTION, uintptr(wakeSignal), 0, uintptr(unsafe.Pointer(&act)), size, 0, 0); e != 0 {
		return
	}
	act.flags &^= 0x10000000 // SA_RESTART
	unix.RawSyscall6(unix.SYS_RT_SIGACTION, uintptr(wakeSignal), uintptr(unsafe.Pointer(&act)), 0, size, 0, 0)
})

// interruptible runs call, which may block in the kernel for as long as a
// program likes to keep a lock, and has it end with EINTR once ctx is done: the
// guest's program was killed, or its time was up.
func interruptible(ctx context.Context, call func() syscall.Errno) syscall.Errno {
	wakeSignalEndsCalls()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	tid := unix.Gettid()
	over, quiet := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(quiet)
		select {
		case <-over:
			return
		case <-ctx.Done():
		}
		for wait := time.Millisecond; ; wait = min(2*wait, time.Second) {
			// Not once: the call may not have got as far as to block.
			unix.Tgkill(unix.Getpid(), tid, wakeSignal)
			select {
			case <-over:
				return
			case <-time.After(wait):
			}
		}
	}()
	errno := call()
	close(over)
	<-quiet
	unix.Gettid() // a signal still on its way hits this call, not a later one
	return errno
}
