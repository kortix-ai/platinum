package main

import (
	"context"
	"time"

	"golang.org/x/sys/unix"
)

// mountWatch wakes a waiter when this process's mount table changes. The
// kernel flags an open /proc/self/mountinfo POLLPRI|POLLERR on every mount or
// unmount in the namespace after the file was opened (fs/proc_namespace.c,
// mounts_poll), so a client's mount is seen the moment it lands instead of on
// the waiter's next tick.
//
// Open it BEFORE the first look at the mount table: a mount that lands
// between that look and the wait still wakes it.
type mountWatch struct{ fd int }

// newMountWatch opens the watch; nil when /proc cannot be opened (the
// waiter then sleeps its bound each time, as a plain poll).
func newMountWatch() *mountWatch {
	fd, err := unix.Open("/proc/self/mountinfo", unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil
	}
	return &mountWatch{fd: fd}
}

func (w *mountWatch) close() {
	if w != nil {
		_ = unix.Close(w.fd)
	}
}

// wait blocks until the mount table changes, ctx ends or max passes. A
// missed or spurious wake costs one look at the mount table, never a lost
// mount: callers check what they wait for again after every return.
func (w *mountWatch) wait(ctx context.Context, max time.Duration) {
	if dl, ok := ctx.Deadline(); ok {
		if d := time.Until(dl); d < max {
			max = d
		}
	}
	if max <= 0 {
		return
	}
	if w == nil {
		t := time.NewTimer(max)
		defer t.Stop()
		select {
		case <-ctx.Done():
		case <-t.C:
		}
		return
	}
	ms := int(max / time.Millisecond)
	if ms < 1 {
		ms = 1
	}
	fds := []unix.PollFd{{Fd: int32(w.fd), Events: unix.POLLPRI}}
	for {
		_, err := unix.Poll(fds, ms)
		if err != unix.EINTR {
			return
		}
	}
}
