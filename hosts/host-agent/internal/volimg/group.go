package volimg

import (
	"context"
	"fmt"
	"runtime/debug"
	"sync"
)

// PanicError is a panic caught in work that parses stored data. Images and
// indexes are derived from guest-written filesystems, so a bug they trip
// fails that work, never the process (and every sandbox it serves).
type PanicError struct {
	Value any
	Stack []byte
}

func (e *PanicError) Error() string { return fmt.Sprintf("panic: %v", e.Value) }

// PanicValue is the recovered value, for a caller that must tell a memory
// fault (a runtime.Error with an Addr) from any other panic.
func (e *PanicError) PanicValue() any { return e.Value }

// Catch, deferred directly (defer volimg.Catch(&err)), turns a panic in the
// calling function into *err.
func Catch(err *error) {
	if p := recover(); p != nil {
		*err = &PanicError{Value: p, Stack: debug.Stack()}
	}
}

// Safely runs fn, turning a panic into an error. A memory fault counts: fn
// may read a mapping (a mount's epoch files, through Dirty or Image.ReadAt)
// that was unmapped under it, and without SetPanicOnFault the runtime ends
// the process on it, and every volume the process serves with it.
func Safely(fn func() error) (err error) {
	defer debug.SetPanicOnFault(debug.SetPanicOnFault(true))
	defer Catch(&err)
	return fn()
}

// group runs bounded concurrent work and keeps the first error, cancelling
// the shared context on failure (errgroup without the extra module). A panic
// in the work is its error: the goroutine is outside every caller's recover.
type group struct {
	wg     sync.WaitGroup
	sem    chan struct{}
	once   sync.Once
	err    error
	cancel context.CancelFunc
}

func newGroup(ctx context.Context, limit int) (*group, context.Context) {
	cctx, cancel := context.WithCancel(ctx)
	return &group{sem: make(chan struct{}, max(limit, 1)), cancel: cancel}, cctx
}

func (g *group) Go(fn func() error) {
	g.sem <- struct{}{}
	g.wg.Add(1)
	go func() {
		defer func() { <-g.sem; g.wg.Done() }()
		if err := Safely(fn); err != nil {
			g.once.Do(func() { g.err = err; g.cancel() })
		}
	}()
}

func (g *group) Wait() error {
	g.wg.Wait()
	g.cancel()
	return g.err
}
