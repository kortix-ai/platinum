package vold

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"
)

// batchFetchTimeout bounds one batch's fetch, which no caller's context ends.
const batchFetchTimeout = 2 * time.Minute

// manyResult is what EnsureMany found for one block.
type manyResult struct {
	// Local: the block was already in the cache.
	Local bool
	// Fetched: this call fetched it (else it joined another's fetch, or it
	// was local).
	Fetched bool
	Raw     []byte
	Err     error
}

// EnsureMany is Ensure for several blocks of org fetched together: the
// blocks that are neither in the cache nor already being fetched are claimed
// (so a read of one joins this fetch, as it would a single one) and handed to
// fetch as indexes into shas, which calls done for each as soon as that block
// is in hand, possibly from several goroutines. A claimed block fetch never
// finished, because fetch returned or panicked first, fails with an error
// and releases its waiters. Blocks another caller is fetching are waited for.
func (l *L1) EnsureMany(ctx context.Context, org string, shas []string, fetch func(ctx context.Context, idx []int, done func(i int, raw []byte, err error))) []manyResult {
	res := make([]manyResult, len(shas))
	calls := make([]*l1Call, len(shas))
	others := make([]*l1Call, len(shas))
	var mine []int
	for i, sha := range shas {
		key := l1Key(org, sha)
		if l.lookup(key) != nil {
			res[i].Local = true
			continue
		}
		l.mu.Lock()
		if o := l.flight[key]; o != nil {
			others[i] = o
		} else if l.storedLocked(key) {
			res[i].Local = true
		} else {
			c := &l1Call{done: make(chan struct{}), batch: true, since: time.Now()}
			l.flight[key] = c
			calls[i] = c
			mine = append(mine, i)
		}
		l.mu.Unlock()
	}

	var mu sync.Mutex
	finished := make([]bool, len(shas))
	finish := func(i int, raw []byte, err error) {
		mu.Lock()
		if finished[i] || calls[i] == nil {
			mu.Unlock()
			return
		}
		finished[i] = true
		mu.Unlock()
		c, sha := calls[i], shas[i]
		stored := false
		if err == nil {
			if len(raw) != BlockSize {
				err = fmt.Errorf("block %s: %d bytes", sha, len(raw))
			} else {
				stored, err = l.insert(org, sha, raw)
			}
		}
		if err == nil {
			l.Fetches.Add(1)
			l.noteBatchBlock(time.Since(c.since))
			if !stored {
				c.raw = raw
			}
		}
		c.err = err
		l.mu.Lock()
		delete(l.flight, l1Key(org, sha))
		l.mu.Unlock()
		close(c.done)
		res[i].Fetched, res[i].Err = err == nil, err
		if err == nil {
			res[i].Raw = raw
		}
	}
	if len(mine) > 0 {
		func() {
			defer func() {
				p := recover()
				for _, i := range mine {
					if p != nil {
						finish(i, nil, fmt.Errorf("vold: panic: %v", p))
					} else {
						finish(i, nil, errors.New("block fetch ended without the block"))
					}
				}
				if p != nil {
					panic(p)
				}
			}()
			// The fetch outlives a cancelled caller, so others can still use
			// it, but not for ever.
			fctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), batchFetchTimeout)
			defer cancel()
			fetch(fctx, mine, finish)
		}()
	}
	for i, o := range others {
		if o == nil {
			continue
		}
		select {
		case <-o.done:
			res[i].Raw, res[i].Err = o.raw, o.err
		case <-ctx.Done():
			res[i].Err = ctx.Err()
		}
	}
	return res
}
