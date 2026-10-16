package cas

import (
	"context"
	"log"
	"os"
	"strconv"
	"time"
)

// Hedged chunk GETs bound the foreground restore tail that a single stalled S3
// request otherwise sets.
//
// A memory restore waits for EVERY chunk, so its latency is the slowest of
// hundreds of GETs. When one of them stalls (no first byte, or a body that
// stops), chunkGetTimeout(0) waits the full 8 s before the retry that then
// lands in milliseconds. Load lane 2026-10-16 (prod build, 2 hosts, prod's own
// mix): every remote resume over 1.5 s had exactly one memory chunk GET in the
// >5 s bucket and s3_errors=1, and memory_materialize sat at 8.2-8.6 s while
// its other 160 GETs took 5-50 ms. Prod shows the same signature on ~0.35% of
// fetches.
//
// So a foreground GET still running after hedgeDelay gets a second, identical
// GET on a fresh connection; the first verified-good answer wins and the other
// is cancelled. Healthy GETs finish far below the delay (prod's slowest healthy
// samples are in the 1-5 s buckets only under whole-link saturation), so hedges
// are rare, and a host-wide budget caps them so a genuinely saturated link is
// never asked to carry twice the traffic. Background materializes (warmer,
// prewarm, migrate target-pull) are never hedged: nobody is waiting on them.

const (
	defaultHedgeDelay  = time.Second
	defaultHedgeBudget = 8
)

// hedgeDelayFromEnv reads PT_CAS_HEDGE_MS (0 disables hedging).
func hedgeDelayFromEnv() time.Duration {
	if v := os.Getenv("PT_CAS_HEDGE_MS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 {
			log.Printf("[cas] chunk GET hedge delay = %d ms (from PT_CAS_HEDGE_MS)", n)
			return time.Duration(n) * time.Millisecond
		}
	}
	return defaultHedgeDelay
}

// hedgeBudgetFromEnv reads PT_CAS_HEDGE_MAX: hedged GETs in flight host-wide.
func hedgeBudgetFromEnv() int {
	if v := os.Getenv("PT_CAS_HEDGE_MAX"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 0 && n <= 256 {
			return n
		}
	}
	return defaultHedgeBudget
}

type hedgeCtxKey struct{}

// withChunkHedging marks ctx as a foreground materialize whose chunk GETs may
// be hedged.
func withChunkHedging(ctx context.Context) context.Context {
	return context.WithValue(ctx, hedgeCtxKey{}, true)
}

func chunkHedgingAllowed(ctx context.Context) bool {
	v, _ := ctx.Value(hedgeCtxKey{}).(bool)
	return v
}

// s3GetChunkBlobHedged is s3GetChunkBlob plus, for a foreground fetch, one
// hedged duplicate once the first GET has run for hedgeDelay. It returns the
// first successful blob; it fails only when every GET it started failed. The
// caller still decodes and sha-verifies the blob, exactly as before.
func (m *Materializer) s3GetChunkBlobHedged(ctx context.Context, bucket, key string, timeout time.Duration, tr *fetchTrace) ([]byte, error) {
	if m.hedgeDelay <= 0 || m.hedgeSlots == nil || !chunkHedgingAllowed(ctx) {
		return m.s3GetChunkBlob(ctx, bucket, key, timeout)
	}
	gctx, cancel := context.WithCancel(ctx)
	defer cancel() // the loser stops as soon as a winner is chosen

	type result struct {
		blob  []byte
		err   error
		hedge bool
	}
	out := make(chan result, 2) // buffered: a late loser never blocks
	go func() {
		blob, err := m.s3GetChunkBlob(gctx, bucket, key, timeout)
		out <- result{blob: blob, err: err}
	}()

	timer := time.NewTimer(m.hedgeDelay)
	defer timer.Stop()
	inflight, hedged := 1, false
	var firstErr error
	for {
		select {
		case r := <-out:
			inflight--
			if r.err == nil {
				if r.hedge && tr.s3HedgeWins < 255 {
					tr.s3HedgeWins++
				}
				return r.blob, nil
			}
			if firstErr == nil {
				firstErr = r.err
			}
			// A primary that fails before any hedge is unchanged behaviour:
			// the caller's backed-off retry handles it. Once a hedge is in
			// flight, wait for it instead of failing the attempt.
			if inflight == 0 {
				return nil, firstErr
			}
		case <-timer.C:
			if hedged {
				continue
			}
			select {
			case m.hedgeSlots <- struct{}{}:
			default:
				// Budget spent elsewhere: keep waiting on the primary, and try
				// again one delay later.
				timer.Reset(m.hedgeDelay)
				continue
			}
			hedged = true
			inflight++
			if tr.s3Hedges < 255 {
				tr.s3Hedges++
			}
			go func() {
				defer func() { <-m.hedgeSlots }()
				blob, err := m.s3GetChunkBlob(gctx, bucket, key, timeout)
				out <- result{blob: blob, err: err, hedge: true}
			}()
		}
	}
}
