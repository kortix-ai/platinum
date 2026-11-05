package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
)

const (
	// Files up to this size are fetched whole on first read: one request,
	// then every read is local. Larger files are fetched in blocks.
	wholeFileMax = 8 << 20
	blockSize    = 4 << 20
)

// Volume is a read-only view of one commit: the tree from the listing plus
// a content cache on local disk. The commit is immutable, so a cached byte is
// valid forever and is never revalidated.
type Volume struct {
	api  *API
	tree *Tree
	dir  string // cache directory of this commit
	ctx  context.Context

	mu      sync.Mutex
	flights map[string]*flight

	Fetches   atomic.Int64 // requests for content
	FetchedB  atomic.Int64
	CacheHits atomic.Int64
}

type flight struct {
	done chan struct{}
	err  error
}

func OpenVolume(ctx context.Context, api *API, tree *Tree, cacheRoot string) (*Volume, error) {
	dir := filepath.Join(cacheRoot, safe(api.volume), tree.Commit)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &Volume{api: api, tree: tree, dir: dir, ctx: ctx, flights: map[string]*flight{}}, nil
}

func safe(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:8])
}

func (v *Volume) keyOf(n *Node) string {
	h := sha256.Sum256([]byte(n.Path))
	return filepath.Join(v.dir, hex.EncodeToString(h[:16]))
}

// once runs fetch for key unless the file at key already exists, joining a
// fetch already in flight.
func (v *Volume) once(key string, fetch func() ([]byte, error)) error {
	if _, err := os.Stat(key); err == nil {
		v.CacheHits.Add(1)
		return nil
	}
	v.mu.Lock()
	if f := v.flights[key]; f != nil {
		v.mu.Unlock()
		<-f.done
		return f.err
	}
	f := &flight{done: make(chan struct{})}
	v.flights[key] = f
	v.mu.Unlock()
	defer func() {
		v.mu.Lock()
		delete(v.flights, key)
		v.mu.Unlock()
		close(f.done)
	}()
	if _, err := os.Stat(key); err == nil {
		return nil
	}
	b, err := fetch()
	if err != nil {
		f.err = err
		return err
	}
	v.Fetches.Add(1)
	v.FetchedB.Add(int64(len(b)))
	tmp := fmt.Sprintf("%s.tmp%d", key, os.Getpid())
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		f.err = err
		return err
	}
	if err := os.Rename(tmp, key); err != nil {
		f.err = err
	}
	return f.err
}

// ReadAt fills dest from the file at off and returns how many bytes it read.
func (v *Volume) ReadAt(n *Node, dest []byte, off int64) (int, error) {
	if n.Type != "file" {
		return 0, errors.New("not a regular file")
	}
	if off >= n.Size || len(dest) == 0 {
		return 0, nil
	}
	if int64(len(dest)) > n.Size-off {
		dest = dest[:n.Size-off]
	}
	key := v.keyOf(n)
	if n.Size <= wholeFileMax {
		if err := v.once(key, func() ([]byte, error) { return v.wholeFile(n) }); err != nil {
			return 0, err
		}
		return readFileAt(key, dest, off)
	}
	got := 0
	for got < len(dest) {
		pos := off + int64(got)
		blk := pos / blockSize
		bkey := fmt.Sprintf("%s.%d", key, blk)
		if err := v.once(bkey, func() ([]byte, error) { return v.block(n, blk) }); err != nil {
			return got, err
		}
		if next := (blk + 1) * blockSize; next < n.Size {
			nk := fmt.Sprintf("%s.%d", key, blk+1)
			go func() { _ = v.once(nk, func() ([]byte, error) { return v.block(n, blk+1) }) }()
		}
		k, err := readFileAt(bkey, dest[got:], pos-blk*blockSize)
		got += k
		if err != nil {
			return got, err
		}
		if k == 0 {
			break
		}
	}
	return got, nil
}

func (v *Volume) wholeFile(n *Node) ([]byte, error) {
	b, err := v.api.Read(v.ctx, v.tree.Commit, n.Path, 0, 0)
	if err != nil {
		return nil, err
	}
	if int64(len(b)) != n.Size {
		return nil, fmt.Errorf("%s: got %d bytes, the listing says %d", n.Path, len(b), n.Size)
	}
	return b, nil
}

func (v *Volume) block(n *Node, blk int64) ([]byte, error) {
	off := blk * blockSize
	want := int64(blockSize)
	if off+want > n.Size {
		want = n.Size - off
	}
	b, err := v.api.Read(v.ctx, v.tree.Commit, n.Path, off, want)
	if err != nil {
		return nil, err
	}
	if int64(len(b)) != want {
		return nil, fmt.Errorf("%s block %d: got %d bytes, want %d", n.Path, blk, len(b), want)
	}
	return b, nil
}

func readFileAt(name string, dest []byte, off int64) (int, error) {
	f, err := os.Open(name)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	k, err := f.ReadAt(dest, off)
	if err != nil && k > 0 {
		err = nil
	}
	if err != nil && err.Error() == "EOF" {
		err = nil
	}
	return k, err
}

// Readlink returns a symlink's target, from the listing or one stat.
func (v *Volume) Readlink(n *Node) (string, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if n.target != nil {
		return *n.target, nil
	}
	st, err := v.api.Stat(v.ctx, v.tree.Commit, n.Path)
	if err != nil {
		return "", err
	}
	if st.SymlinkTarget == nil {
		return "", errors.New("not a symlink")
	}
	n.target = st.SymlinkTarget
	return *n.target, nil
}
