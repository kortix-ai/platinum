package main

import (
	"sync"
	"time"
)

// A stop or a delete ends by its command's deadline, all its steps together.
//
// Each step has a bound of its own, and they add up: the last commits, the end of the
// VM, the commits after its memory image, the closes. The control plane gives the command
// one deadline for all of it and settles the sandbox without this host after that. So a
// step takes its own bound only as far as the command can spare it.

// What a step gets however late it comes. A VM that is still up is to be ended, and its
// volumes closed, also by a command that is over its time. Vars so tests need not wait.
var (
	volCommitFloor = 5 * time.Second
	vmEndFloor     = 10 * time.Second
	volCloseFloor  = 10 * time.Second
)

var stopDeadlines sync.Map // sandbox id -> time.Time, while its stop or delete runs

// noteStopDeadline has the steps of c share its deadline until done is called.
func noteStopDeadline(sandboxID string, c hostCommand) (done func()) {
	by, ok := cmdExecDeadline(c)
	if !ok {
		return func() {}
	}
	stopDeadlines.Store(sandboxID, by)
	return func() { stopDeadlines.CompareAndDelete(sandboxID, by) } // a later command keeps its own
}

// stopStep is how long a step may take: want, or what its command has left once after is
// kept for the steps behind it, and floor at the least. Outside a stop or a delete it is
// want.
func stopStep(sandboxID string, want, after, floor time.Duration) time.Duration {
	by, ok := stopDeadlines.Load(sandboxID)
	if !ok {
		return want
	}
	return min(want, max(time.Until(by.(time.Time))-after, floor))
}
