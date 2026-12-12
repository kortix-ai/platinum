package volimg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/minio/minio-go/v7"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// The flush chain of one (mount, generation) of a volume: one small link
// object per durable flush, at a key derived from its sequence number
// (docs/internal/shared-volumes.md §4.4, milestone A).
//
//	vol/<org>/<volumeID>/flushchain/<mountID>/g<generation>/<seq, 20 digits>
//
// A link is written create-only (If-None-Match: *), so:
//   - the chain's head is off the host: the highest seq listed;
//   - the chain can be sealed: whoever replays it after a host loss writes a
//     seal at the next seq first, and the old host's next flush then fails to
//     create its link and returns EIO, so it never acknowledges an fsync the
//     replay did not see.

// ErrPruneWithoutSeal is a PruneFlushChain with no seal to keep: it would
// delete the seal, and a chain without one accepts its lost writer's next
// flush.
var ErrPruneWithoutSeal = errors.New("prune flush chain: no seal to keep")

// ErrFlushLinkExists is a create-only put that found the key taken: another
// writer (a replay's seal, or this writer's own earlier attempt) has it.
var ErrFlushLinkExists = errors.New("flush link exists")

// FlushChainStore keeps flush chains. S3Store and MemStore implement it.
type FlushChainStore interface {
	PutFlushLink(ctx context.Context, org, volumeID, mountID string, gen int, seq int64, body []byte) error
	ListFlushLinks(ctx context.Context, org, volumeID, mountID string, gen int) ([]int64, error)
	GetFlushLink(ctx context.Context, org, volumeID, mountID string, gen int, seq int64) ([]byte, error)
	// PutFlushCommit records, create-only, which epoch a commit id is cut
	// from, before that commit is submitted; GetFlushCommit reads it back
	// (ErrNotFound when the commit was never cut by this generation).
	PutFlushCommit(ctx context.Context, org, volumeID, mountID string, gen int, commitID string, body []byte) error
	GetFlushCommit(ctx context.Context, org, volumeID, mountID string, gen int, commitID string) ([]byte, error)
	// DeleteFlushChain removes a settled generation's whole chain.
	DeleteFlushChain(ctx context.Context, org, volumeID, mountID string, gen int) error
	// PruneFlushChain removes every object of a generation's chain except the
	// link at keepSeq, the chain's seal, so its writer stays refused. It
	// refuses keepSeq <= 0 (ErrPruneWithoutSeal): only DeleteFlushChain, for
	// a generation that settled itself, removes a chain whole.
	PruneFlushChain(ctx context.Context, org, volumeID, mountID string, gen int, keepSeq int64) error
}

func flushChainPrefix(org, volumeID, mountID string, gen int) string {
	return fmt.Sprintf("vol/%s/%s/flushchain/%s/g%d/", org, volumeID, mountID, gen)
}

// FlushCommitKey is the store-relative key of one commit marker. Commit
// markers sit under c/, beside the 20-digit links, so a listing of links
// never sees them.
func FlushCommitKey(org, volumeID, mountID string, gen int, commitID string) string {
	return flushChainPrefix(org, volumeID, mountID, gen) + "c/" + commitID
}

// FlushLinkKey is the store-relative key of one link.
func FlushLinkKey(org, volumeID, mountID string, gen int, seq int64) string {
	return fmt.Sprintf("%s%020d", flushChainPrefix(org, volumeID, mountID, gen), seq)
}

func parseLinkSeq(prefix, key string) (int64, bool) {
	rest, ok := strings.CutPrefix(key, prefix)
	if !ok || len(rest) != 20 {
		return 0, false
	}
	n, err := strconv.ParseInt(rest, 10, 64)
	return n, err == nil
}

// flushLinkPutTimeout bounds one create-only PUT; the caller's context bounds
// the retries.
const flushLinkPutTimeout = 10 * time.Second

// PutFlushLink creates one link, or answers ErrFlushLinkExists. minio-go
// (v7.0.66) can only send a quoted If-None-Match, which Scaleway refuses
// (405), so the PUT goes through a presigned URL with the header unquoted,
// as RFC 9110 writes the wildcard. Measured on Scaleway 2026-11-04: a second
// create answers 412.
func (s *S3Store) PutFlushLink(ctx context.Context, org, volumeID, mountID string, gen int, seq int64, body []byte) error {
	return s.createOnly(ctx, s.key(FlushLinkKey(org, volumeID, mountID, gen, seq)), body)
}

// PutFlushCommit is PutFlushLink for a commit marker.
func (s *S3Store) PutFlushCommit(ctx context.Context, org, volumeID, mountID string, gen int, commitID string, body []byte) error {
	return s.createOnly(ctx, s.key(FlushCommitKey(org, volumeID, mountID, gen, commitID)), body)
}

// GetFlushCommit reads a commit marker.
func (s *S3Store) GetFlushCommit(ctx context.Context, org, volumeID, mountID string, gen int, commitID string) ([]byte, error) {
	return s.getChainObject(ctx, s.key(FlushCommitKey(org, volumeID, mountID, gen, commitID)))
}

// DeleteFlushChain removes every object under the generation's chain.
func (s *S3Store) DeleteFlushChain(ctx context.Context, org, volumeID, mountID string, gen int) error {
	return pts3.Retry(ctx, 3, func(ctx context.Context) error {
		return s.removeFlushChain(ctx, org, volumeID, mountID, gen, 0)
	})
}

// PruneFlushChain removes every object under the generation's chain but the link at keepSeq.
func (s *S3Store) PruneFlushChain(ctx context.Context, org, volumeID, mountID string, gen int, keepSeq int64) error {
	if keepSeq <= 0 {
		return ErrPruneWithoutSeal
	}
	return pts3.Retry(ctx, 3, func(ctx context.Context) error {
		return s.removeFlushChain(ctx, org, volumeID, mountID, gen, keepSeq)
	})
}

func (s *S3Store) removeFlushChain(ctx context.Context, org, volumeID, mountID string, gen int, keepSeq int64) error {
	prefix := s.key(flushChainPrefix(org, volumeID, mountID, gen))
	keep := ""
	if keepSeq > 0 {
		keep = s.key(FlushLinkKey(org, volumeID, mountID, gen, keepSeq))
	}
	objs := make(chan minio.ObjectInfo)
	var listErr error
	go func() {
		defer close(objs)
		for o := range s.mc.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Prefix: prefix, Recursive: true}) {
			if o.Err != nil {
				listErr = o.Err
				return
			}
			if o.Key == keep {
				continue
			}
			select {
			case objs <- o:
			case <-ctx.Done():
				return
			}
		}
	}()
	var first error
	for r := range s.mc.RemoveObjects(ctx, s.bucket, objs, minio.RemoveObjectsOptions{}) {
		if r.Err != nil && first == nil {
			first = r.Err
		}
	}
	if first == nil {
		// RemoveObjects has drained objs, so the lister has returned.
		first = listErr
	}
	return first
}

// createOnly creates key with body, or answers ErrFlushLinkExists.
func (s *S3Store) createOnly(ctx context.Context, key string, body []byte) error {
	var last error
	for attempt := 0; attempt < 6; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return fmt.Errorf("create %s: %w (last: %v)", key, ctx.Err(), last)
			case <-time.After(time.Duration(50<<attempt) * time.Millisecond):
			}
		}
		created, err := s.putIfAbsent(ctx, key, body)
		if err == nil && created {
			return nil
		}
		if err == nil {
			return ErrFlushLinkExists
		}
		last = err
	}
	return fmt.Errorf("create %s: %w", key, last)
}

func (s *S3Store) putIfAbsent(ctx context.Context, key string, body []byte) (created bool, err error) {
	if err := s.acquire(ctx); err != nil {
		return false, err
	}
	defer s.release(ctx)
	pctx, cancel := context.WithTimeout(ctx, flushLinkPutTimeout)
	defer cancel()
	u, err := s.mc.PresignedPutObject(pctx, s.bucket, key, time.Minute)
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(pctx, http.MethodPut, u.String(), bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.ContentLength = int64(len(body))
	req.Header.Set("If-None-Match", "*")
	resp, err := flushLinkHTTP.Do(req)
	if err != nil {
		return false, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	switch {
	case resp.StatusCode/100 == 2:
		return true, nil
	case resp.StatusCode == http.StatusPreconditionFailed:
		return false, nil
	default:
		return false, fmt.Errorf("create-only PUT: HTTP %d", resp.StatusCode)
	}
}

var flushLinkHTTP = &http.Client{Timeout: flushLinkPutTimeout}

// ListFlushLinks returns the chain's sequence numbers, ascending. A 405 that
// Scaleway sometimes answers for a valid listing is retried like a 5xx.
func (s *S3Store) ListFlushLinks(ctx context.Context, org, volumeID, mountID string, gen int) ([]int64, error) {
	rel := flushChainPrefix(org, volumeID, mountID, gen)
	prefix := s.key(rel)
	var last error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(100<<attempt) * time.Millisecond):
			}
		}
		var seqs []int64
		var err error
		for o := range s.mc.ListObjects(ctx, s.bucket, minio.ListObjectsOptions{Prefix: prefix}) {
			if o.Err != nil {
				err = o.Err
				break
			}
			if n, ok := parseLinkSeq(prefix, o.Key); ok {
				seqs = append(seqs, n)
			}
		}
		if err == nil {
			sort.Slice(seqs, func(i, j int) bool { return seqs[i] < seqs[j] })
			return seqs, nil
		}
		last = err
	}
	return nil, fmt.Errorf("list flush chain %s: %w", rel, last)
}

// GetFlushLink reads one link; a link that is not there is ErrNotFound.
func (s *S3Store) GetFlushLink(ctx context.Context, org, volumeID, mountID string, gen int, seq int64) ([]byte, error) {
	return s.getChainObject(ctx, s.key(FlushLinkKey(org, volumeID, mountID, gen, seq)))
}

// getChainObject reads one chain object, retrying Scaleway's transient 405
// like a 5xx; a missing key is ErrNotFound.
func (s *S3Store) getChainObject(ctx context.Context, key string) ([]byte, error) {
	var last error
	for attempt := 0; attempt < 5; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(100<<attempt) * time.Millisecond):
			}
		}
		obj, err := s.mc.GetObject(ctx, s.bucket, key, minio.GetObjectOptions{})
		if err == nil {
			b, rerr := io.ReadAll(obj)
			obj.Close()
			if rerr == nil {
				return b, nil
			}
			err = rerr
		}
		if minio.ToErrorResponse(err).Code == "NoSuchKey" {
			return nil, ErrNotFound
		}
		last = err
	}
	return nil, fmt.Errorf("get %s: %w", key, last)
}

// MemStore's chain: the same contract, in memory.

func (m *MemStore) PutFlushLink(_ context.Context, org, volumeID, mountID string, gen int, seq int64, body []byte) error {
	key := FlushLinkKey(org, volumeID, mountID, gen, seq)
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.objs[key]; ok {
		return ErrFlushLinkExists
	}
	m.objs[key] = append([]byte(nil), body...)
	m.Puts++
	return nil
}

func (m *MemStore) ListFlushLinks(_ context.Context, org, volumeID, mountID string, gen int) ([]int64, error) {
	prefix := flushChainPrefix(org, volumeID, mountID, gen)
	m.mu.Lock()
	defer m.mu.Unlock()
	var seqs []int64
	for k := range m.objs {
		if n, ok := parseLinkSeq(prefix, k); ok {
			seqs = append(seqs, n)
		}
	}
	sort.Slice(seqs, func(i, j int) bool { return seqs[i] < seqs[j] })
	return seqs, nil
}

func (m *MemStore) GetFlushLink(_ context.Context, org, volumeID, mountID string, gen int, seq int64) ([]byte, error) {
	if b, ok := m.get(FlushLinkKey(org, volumeID, mountID, gen, seq)); ok {
		return b, nil
	}
	return nil, ErrNotFound
}

func (m *MemStore) PutFlushCommit(_ context.Context, org, volumeID, mountID string, gen int, commitID string, body []byte) error {
	key := FlushCommitKey(org, volumeID, mountID, gen, commitID)
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.objs[key]; ok {
		return ErrFlushLinkExists
	}
	m.objs[key] = append([]byte(nil), body...)
	m.Puts++
	return nil
}

func (m *MemStore) GetFlushCommit(_ context.Context, org, volumeID, mountID string, gen int, commitID string) ([]byte, error) {
	if b, ok := m.get(FlushCommitKey(org, volumeID, mountID, gen, commitID)); ok {
		return b, nil
	}
	return nil, ErrNotFound
}

func (m *MemStore) DeleteFlushChain(_ context.Context, org, volumeID, mountID string, gen int) error {
	m.removeFlushChain(org, volumeID, mountID, gen, 0)
	return nil
}

// PruneFlushChain removes every object under the generation's chain but the link at keepSeq.
func (m *MemStore) PruneFlushChain(_ context.Context, org, volumeID, mountID string, gen int, keepSeq int64) error {
	if keepSeq <= 0 {
		return ErrPruneWithoutSeal
	}
	m.removeFlushChain(org, volumeID, mountID, gen, keepSeq)
	return nil
}

func (m *MemStore) removeFlushChain(org, volumeID, mountID string, gen int, keepSeq int64) {
	prefix := flushChainPrefix(org, volumeID, mountID, gen)
	keep := ""
	if keepSeq > 0 {
		keep = FlushLinkKey(org, volumeID, mountID, gen, keepSeq)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for k := range m.objs {
		if strings.HasPrefix(k, prefix) && k != keep {
			delete(m.objs, k)
		}
	}
}
