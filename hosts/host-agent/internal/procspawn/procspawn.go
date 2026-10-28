// Package procspawn starts children that carry Pdeathsig.
package procspawn

import (
	"os/exec"
	"runtime"
	"sync"
)

// reqs feeds the one OS thread every such child is forked from.
var (
	once sync.Once
	reqs chan req
)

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
// caller still Waits on it from any goroutine.
func Start(cmd *exec.Cmd) error {
	once.Do(func() {
		reqs = make(chan req)
		go func() {
			runtime.LockOSThread() // never unlocked: the thread must not end
			for r := range reqs {
				r.err <- r.cmd.Start()
			}
		}()
	})
	r := req{cmd: cmd, err: make(chan error, 1)}
	reqs <- r
	return <-r.err
}
