// Package procspawn starts children that carry Pdeathsig.
package procspawn

import (
	"context"
	"os/exec"
	"runtime"
	"sync"
)

// spawners is how many threads children are forked from: a fork that stalls
// (a jail's clone waiting on namespace teardown) holds up only its own.
const spawners = 4

// reqs feeds the OS threads every such child is forked from.
var (
	once sync.Once
	reqs chan req
)

// startFn is exec.Cmd.Start; tests stand in a slow one.
var startFn = (*exec.Cmd).Start

type req struct {
	cmd *exec.Cmd
	err chan error
}

// Start starts cmd from a thread that lives as long as the process. Pdeathsig
// fires when the THREAD that forked the child exits, not the process; the
// runtime runs goroutines on any thread, and a goroutine that locks its
// thread and returns (a ublk queue, when its device stops) takes the thread
// with it. A child forked from such a thread was SIGKILLed mid-run: a
// pt-volfs walk failed its next call "write |1: broken pipe", a replica exec
// came back exit -1. Anything started with Pdeathsig goes through here; the
// caller still Waits on it from any goroutine. ctx bounds only the wait for a
// free thread: once handed over, the start runs to its end.
func Start(ctx context.Context, cmd *exec.Cmd) error {
	once.Do(func() {
		reqs = make(chan req)
		for range spawners {
			go func() {
				runtime.LockOSThread() // never unlocked: the thread must not end
				for r := range reqs {
					r.err <- startFn(r.cmd)
				}
			}()
		}
	})
	r := req{cmd: cmd, err: make(chan error, 1)}
	select {
	case reqs <- r:
	case <-ctx.Done():
		return ctx.Err()
	}
	return <-r.err
}
