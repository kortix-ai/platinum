//go:build linux

package main

import (
	"errors"
	"fmt"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// juicefsSyncFSOpenError preserves the only errno sandbox-delete may use to
// select its separately-proven ghost-export path. Callers other than that path
// continue to receive the same public error text.
type juicefsSyncFSOpenError struct{ err error }

func (e *juicefsSyncFSOpenError) Error() string {
	return "JuiceFS export cannot be opened for host flush"
}
func (e *juicefsSyncFSOpenError) Unwrap() error { return e.err }

func juicefsSyncFSOpenENOENT(err error) bool {
	var openErr *juicefsSyncFSOpenError
	return errors.As(err, &openErr) && errors.Is(openErr.err, unix.ENOENT)
}

// juicefsSyncFSNative is the actual second, host-side write barrier. A guest
// sync reaches its virtio-fs client, but it is not proof that the pinned host
// export and JuiceFS client have flushed their staging chunks.
var juicefsSyncFSNative = func(path string) error {
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0)
	if err != nil {
		return &juicefsSyncFSOpenError{err: fmt.Errorf("open export: %w", err)}
	}
	defer unix.Close(fd)
	if err := unix.Syncfs(fd); err != nil {
		return errors.New("JuiceFS host flush was not confirmed")
	}
	return nil
}

var juicefsSyncFSTimeout = 15 * time.Second

type juicefsSyncFSCall struct {
	done chan struct{}
	err  error
}

var juicefsSyncFSCalls struct {
	sync.Mutex
	inflight map[string]*juicefsSyncFSCall
}

// juicefsSyncFS is bounded at the caller even if a disconnected FUSE client
// leaves syncfs in kernel I/O. Only one native call may remain in flight for an
// exact export, so retries cannot pile up uninterruptible goroutines. A timeout
// is explicitly flush-uncertain: callers preserve the transport/state and
// fence capability rather than tearing down or acknowledging a detach.
var juicefsSyncFS = func(path string) error {
	juicefsSyncFSCalls.Lock()
	if juicefsSyncFSCalls.inflight == nil {
		juicefsSyncFSCalls.inflight = make(map[string]*juicefsSyncFSCall)
	}
	call := juicefsSyncFSCalls.inflight[path]
	if call == nil {
		call = &juicefsSyncFSCall{done: make(chan struct{})}
		juicefsSyncFSCalls.inflight[path] = call
		go func() {
			err := juicefsSyncFSNative(path)
			juicefsSyncFSCalls.Lock()
			call.err = err
			delete(juicefsSyncFSCalls.inflight, path)
			close(call.done)
			juicefsSyncFSCalls.Unlock()
		}()
	}
	juicefsSyncFSCalls.Unlock()
	select {
	case <-call.done:
		juicefsSyncFSCalls.Lock()
		err := call.err
		juicefsSyncFSCalls.Unlock()
		return err
	case <-time.After(juicefsSyncFSTimeout):
		return errors.New("JuiceFS host flush timed out; export remains fenced")
	}
}
