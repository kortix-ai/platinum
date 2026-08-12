// Package regionalcache implements the disposable, provider-neutral storage
// used by a regional L2 CAS cache node. It intentionally knows nothing about
// S3 or VM scheduling: callers supply the encoded-chunk verifier and S3 stays
// the authoritative fallback outside this package.
package regionalcache

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var (
	ErrNotFound  = errors.New("regional cache: chunk not found")
	ErrTooLarge  = errors.New("regional cache: chunk exceeds maximum encoded size")
	ErrCapacity  = errors.New("regional cache: insufficient cache capacity")
	ErrVerify    = errors.New("regional cache: chunk verification failed")
	ErrInvalidID = errors.New("regional cache: invalid chunk sha256")
)

// VerifyFunc verifies that encoded is a valid CAS wire object whose decoded
// plaintext hashes to sha. Keeping this injected prevents the cache store from
// owning the CAS codec and makes codec migrations independently testable.
type VerifyFunc func(ctx context.Context, sha string, encoded []byte) error

type StoreConfig struct {
	Root           string
	CapacityBytes  int64
	MaxObjectBytes int64
	HighWatermark  float64
	LowWatermark   float64
	Now            func() time.Time
}

type entry struct {
	size       int64
	lastAccess time.Time
}

type putCall struct {
	done chan struct{}
	size int64
	err  error
}

type Store struct {
	root           string
	capacityBytes  int64
	maxObjectBytes int64
	highBytes      int64
	lowBytes       int64
	verify         VerifyFunc
	now            func() time.Time

	mu       sync.Mutex
	entries  map[string]entry
	inflight map[string]*putCall
	used     int64
	reserved int64
	ready    atomic.Bool
	evicted  atomic.Uint64
}

type StoreStats struct {
	CapacityBytes int64
	HighBytes     int64
	LowBytes      int64
	UsedBytes     int64
	ReservedBytes int64
	Entries       int
	Evictions     uint64
}

func NewStore(cfg StoreConfig, verify VerifyFunc) (*Store, error) {
	if strings.TrimSpace(cfg.Root) == "" {
		return nil, errors.New("regional cache: root is required")
	}
	if cfg.CapacityBytes <= 0 {
		return nil, errors.New("regional cache: capacity must be positive")
	}
	if cfg.MaxObjectBytes <= 0 || cfg.MaxObjectBytes > cfg.CapacityBytes {
		return nil, errors.New("regional cache: max object size must be positive and no larger than capacity")
	}
	if cfg.LowWatermark <= 0 || cfg.HighWatermark <= 0 || cfg.LowWatermark >= cfg.HighWatermark || cfg.HighWatermark > 1 {
		return nil, errors.New("regional cache: require 0 < low watermark < high watermark <= 1")
	}
	if verify == nil {
		return nil, errors.New("regional cache: verifier is required")
	}
	root, err := filepath.Abs(cfg.Root)
	if err != nil {
		return nil, fmt.Errorf("regional cache: resolve root: %w", err)
	}
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, fmt.Errorf("regional cache: create root: %w", err)
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	s := &Store{
		root:           root,
		capacityBytes:  cfg.CapacityBytes,
		maxObjectBytes: cfg.MaxObjectBytes,
		highBytes:      int64(float64(cfg.CapacityBytes) * cfg.HighWatermark),
		lowBytes:       int64(float64(cfg.CapacityBytes) * cfg.LowWatermark),
		verify:         verify,
		now:            now,
		entries:        make(map[string]entry),
		inflight:       make(map[string]*putCall),
	}
	if s.highBytes < cfg.MaxObjectBytes {
		return nil, errors.New("regional cache: high watermark must fit one maximum-sized object")
	}
	if err := s.load(); err != nil {
		return nil, err
	}
	s.ready.Store(true)
	return s, nil
}

func ValidSHA256(v string) bool {
	if len(v) != sha256.Size*2 || strings.ToLower(v) != v {
		return false
	}
	_, err := hex.DecodeString(v)
	return err == nil
}

func (s *Store) load() error {
	// Incomplete publications are never valid cache entries. They are safe to
	// remove because the durable copy lives outside this disposable store.
	if err := filepath.WalkDir(s.root, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".tmp-") {
			return os.Remove(path)
		}
		if !ValidSHA256(d.Name()) || filepath.Base(filepath.Dir(path)) != d.Name()[:2] {
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > s.maxObjectBytes {
			return nil
		}
		s.entries[d.Name()] = entry{size: info.Size(), lastAccess: info.ModTime()}
		s.used += info.Size()
		return nil
	}); err != nil {
		return fmt.Errorf("regional cache: scan root: %w", err)
	}
	if s.used > s.highBytes {
		if err := s.evictLocked(s.lowBytes); err != nil {
			return err
		}
	}
	return nil
}

func (s *Store) chunkPath(sha string) (string, error) {
	if !ValidSHA256(sha) {
		return "", ErrInvalidID
	}
	return filepath.Join(s.root, sha[:2], sha), nil
}

// Open returns the immutable encoded CAS object. A cache hit updates only the
// in-memory eviction clock; it does not turn every read into a metadata write.
func (s *Store) Open(sha string) (*os.File, int64, error) {
	path, err := s.chunkPath(sha)
	if err != nil {
		return nil, 0, err
	}
	s.mu.Lock()
	e, ok := s.entries[sha]
	if ok {
		e.lastAccess = s.now()
		s.entries[sha] = e
	}
	s.mu.Unlock()
	if !ok {
		return nil, 0, ErrNotFound
	}
	f, err := os.Open(path)
	if err == nil {
		return f, e.size, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		s.mu.Lock()
		if current, exists := s.entries[sha]; exists {
			delete(s.entries, sha)
			s.used -= current.size
		}
		s.mu.Unlock()
		return nil, 0, ErrNotFound
	}
	return nil, 0, fmt.Errorf("regional cache: open chunk: %w", err)
}

// Put verifies and atomically publishes an encoded CAS object. It never
// overwrites an existing hash. Concurrent, equivalent PUTs therefore converge
// on exactly one publication without making a partial file visible.
func (s *Store) Put(ctx context.Context, sha string, r io.Reader) (created bool, size int64, err error) {
	path, err := s.chunkPath(sha)
	if err != nil {
		return false, 0, err
	}

	// One caller owns the complete fill for a hash. Followers neither reserve
	// capacity nor write another temporary file; they wait for the leader and
	// reuse its outcome. This matters when the cache has room for one object but
	// receives a burst of identical misses.
	s.mu.Lock()
	if existing, ok := s.entries[sha]; ok {
		s.mu.Unlock()
		return false, existing.size, nil
	}
	if call, ok := s.inflight[sha]; ok {
		s.mu.Unlock()
		select {
		case <-call.done:
			return false, call.size, call.err
		case <-ctx.Done():
			return false, 0, ctx.Err()
		}
	}
	call := &putCall{done: make(chan struct{})}
	s.inflight[sha] = call
	s.mu.Unlock()

	var reservedBytes int64
	defer func() {
		s.mu.Lock()
		if reservedBytes != 0 {
			s.reserved -= reservedBytes
		}
		call.size = size
		call.err = err
		delete(s.inflight, sha)
		close(call.done)
		s.mu.Unlock()
	}()

	encoded, err := io.ReadAll(io.LimitReader(r, s.maxObjectBytes+1))
	if err != nil {
		return false, 0, fmt.Errorf("regional cache: read chunk: %w", err)
	}
	if len(encoded) == 0 {
		return false, 0, fmt.Errorf("%w: empty object", ErrVerify)
	}
	if int64(len(encoded)) > s.maxObjectBytes {
		return false, 0, ErrTooLarge
	}
	if err := s.verify(ctx, sha, encoded); err != nil {
		return false, 0, fmt.Errorf("%w: %v", ErrVerify, err)
	}
	size = int64(len(encoded))

	s.mu.Lock()
	if err := s.reserveLocked(size); err != nil {
		s.mu.Unlock()
		return false, 0, err
	}
	reservedBytes = size
	s.mu.Unlock()

	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return false, 0, fmt.Errorf("regional cache: create shard: %w", err)
	}
	tmp, err := os.CreateTemp(dir, ".tmp-")
	if err != nil {
		return false, 0, fmt.Errorf("regional cache: create temporary chunk: %w", err)
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return false, 0, fmt.Errorf("regional cache: chmod temporary chunk: %w", err)
	}
	if _, err := tmp.Write(encoded); err != nil {
		tmp.Close()
		return false, 0, fmt.Errorf("regional cache: write temporary chunk: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return false, 0, fmt.Errorf("regional cache: sync temporary chunk: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return false, 0, fmt.Errorf("regional cache: close temporary chunk: %w", err)
	}

	// link(2) is an atomic publish-if-absent operation. os.Rename would be
	// atomic but could replace a previously published immutable object.
	if err := os.Link(tmpPath, path); err != nil {
		if errors.Is(err, os.ErrExist) {
			return false, size, nil
		}
		return false, 0, fmt.Errorf("regional cache: publish chunk: %w", err)
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}

	s.mu.Lock()
	if _, exists := s.entries[sha]; !exists {
		s.entries[sha] = entry{size: size, lastAccess: s.now()}
		s.used += size
		created = true
	}
	s.mu.Unlock()
	return created, size, nil
}

func (s *Store) reserveLocked(incoming int64) error {
	if incoming > s.highBytes {
		return ErrCapacity
	}
	projected := s.used + s.reserved + incoming
	if projected > s.highBytes {
		target := s.lowBytes
		if fitTarget := s.highBytes - s.reserved - incoming; fitTarget < target {
			target = fitTarget
		}
		if target < 0 {
			return ErrCapacity
		}
		if err := s.evictLocked(target); err != nil {
			return err
		}
	}
	if s.used+s.reserved+incoming > s.highBytes {
		return ErrCapacity
	}
	s.reserved += incoming
	return nil
}

func (s *Store) evictLocked(target int64) error {
	type candidate struct {
		sha string
		entry
	}
	candidates := make([]candidate, 0, len(s.entries))
	for sha, e := range s.entries {
		candidates = append(candidates, candidate{sha: sha, entry: e})
	}
	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].lastAccess.Equal(candidates[j].lastAccess) {
			return candidates[i].sha < candidates[j].sha
		}
		return candidates[i].lastAccess.Before(candidates[j].lastAccess)
	})
	for _, c := range candidates {
		if s.used <= target {
			break
		}
		path, _ := s.chunkPath(c.sha)
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			continue
		}
		delete(s.entries, c.sha)
		s.used -= c.size
		s.evicted.Add(1)
	}
	if s.used > target {
		return ErrCapacity
	}
	return nil
}

func (s *Store) Ready() bool {
	if !s.ready.Load() {
		return false
	}
	info, err := os.Stat(s.root)
	return err == nil && info.IsDir()
}

func (s *Store) Stats() StoreStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return StoreStats{
		CapacityBytes: s.capacityBytes,
		HighBytes:     s.highBytes,
		LowBytes:      s.lowBytes,
		UsedBytes:     s.used,
		ReservedBytes: s.reserved,
		Entries:       len(s.entries),
		Evictions:     s.evicted.Load(),
	}
}
