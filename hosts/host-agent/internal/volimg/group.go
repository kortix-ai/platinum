package volimg

import (
	"context"
	"sync"
)

// group runs bounded concurrent work and keeps the first error, cancelling
// the shared context on failure (errgroup without the extra module).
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
		if err := fn(); err != nil {
			g.once.Do(func() { g.err = err; g.cancel() })
		}
	}()
}

func (g *group) Wait() error {
	g.wg.Wait()
	g.cancel()
	return g.err
}
