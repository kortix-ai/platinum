package client2

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire"
)

// store is the HTTP content-store client (seqd :7401).
type store struct {
	base string
	alt  []string // other metads' chunk HTTP (comma list in -http): read fallback
	vol  string
	hc   *http.Client

	bytesFetched  atomic.Int64
	chunksFetched atomic.Int64
	bytesSent     atomic.Int64
	treesFetched  atomic.Int64
	lastPut       atomic.Int64 // unix ns of the last chunk PUT that succeeded (progressCtx)
}

// newStore: addr is a comma list of chunk HTTP addresses, one per metad in
// the same order as the ops list. A client starts on the metad its ops
// connection starts on (wire.StartIndex of its id), so clients spread over
// the metads instead of all writing chunks to the first; the others follow
// in list order as fallbacks.
func newStore(addr, vol, id string) *store {
	var bases []string
	for _, a := range wire.Addrs(addr) {
		if !strings.HasPrefix(a, "http") {
			a = "http://" + a
		}
		bases = append(bases, strings.TrimRight(a, "/"))
	}
	if len(bases) == 0 {
		bases = []string{"http://" + addr}
	}
	if i := wire.StartIndex(id, len(bases)); i > 0 {
		bases = append(append([]string{}, bases[i:]...), bases[:i]...)
	}
	tr := &http.Transport{MaxIdleConnsPerHost: 64, MaxConnsPerHost: 64, IdleConnTimeout: 90 * time.Second}
	return &store{base: bases[0], alt: bases[1:], vol: vol, hc: &http.Client{Transport: tr, Timeout: 120 * time.Second}}
}

func shaHex(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func (s *store) get(ctx context.Context, url string) ([]byte, int, error) {
	return s.getFrom(ctx, s.base, url)
}

func (s *store) getFrom(ctx context.Context, base, url string) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, "GET", base+url, nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := s.hc.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return b, resp.StatusCode, err
}

// getChunk reads from the own metad, then from the others (content
// addressed: any copy is correct).
func (s *store) getChunk(ctx context.Context, sha string) ([]byte, error) {
	b, err := s.getChunkFrom(ctx, s.base, sha)
	for _, a := range s.alt {
		if err == nil || ctx.Err() != nil {
			break
		}
		b, err = s.getChunkFrom(ctx, a, sha)
	}
	return b, err
}

func (s *store) getChunkFrom(ctx context.Context, base, sha string) ([]byte, error) {
	var lastErr error
	for try := 0; try < 3; try++ {
		b, code, err := s.getFrom(ctx, base, "/chunk/"+sha)
		if err == nil && code == 200 {
			raw, verr := dedupe.Verify(sha, b)
			if verr != nil {
				lastErr = fmt.Errorf("chunk %s: %v", sha, verr)
				continue
			}
			s.bytesFetched.Add(int64(len(b)))
			s.chunksFetched.Add(1)
			return raw, nil
		}
		if err == nil {
			err = fmt.Errorf("GET chunk %s: HTTP %d", sha, code)
			if code == 404 {
				return nil, err
			}
		}
		lastErr = err
		time.Sleep(time.Duration(try+1) * 50 * time.Millisecond)
	}
	return nil, lastErr
}

// writeBases: where chunks are stored: the own metad, then the others when
// it cannot be reached (a metad killed or restarting). Content addressed:
// any metad's copy serves (reads fall back across them too), so a publish
// need not fail while its metad is away.
func (s *store) writeBases() []string { return append([]string{s.base}, s.alt...) }

func (s *store) missing(ctx context.Context, shas []string) ([]string, error) {
	var out []string
	var err error
	for _, b := range s.writeBases() {
		if out, err = s.missingAt(ctx, b, shas); err == nil || ctx.Err() != nil {
			return out, err
		}
	}
	return out, err
}

func (s *store) missingAt(ctx context.Context, base string, shas []string) ([]string, error) {
	js, _ := json.Marshal(shas)
	req, err := http.NewRequestWithContext(ctx, "POST", base+"/chunks/missing", bytes.NewReader(js))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.hc.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("POST /chunks/missing: HTTP %d: %s", resp.StatusCode, bytes.TrimSpace(b))
	}
	var out []string
	err = json.Unmarshal(b, &out)
	return out, err
}

// errNoSpace: the chunk store is below its free-space reserve (HTTP 507).
var errNoSpace = errors.New("chunk store out of space")

// putChunk stores raw chunk bytes under their sha (sent in the codec's
// stored form: zstd in an envelope when it pays).
func (s *store) putChunk(ctx context.Context, sha string, raw []byte) error {
	data := dedupe.Encode(raw)
	var err error
	for _, b := range s.writeBases() {
		if err = s.putChunkAt(ctx, b, sha, data); err == nil || ctx.Err() != nil {
			return err
		}
	}
	return err
}

func (s *store) putChunkAt(ctx context.Context, base, sha string, data []byte) error {
	var lastErr error
	for try := 0; try < 3; try++ {
		req, err := http.NewRequestWithContext(ctx, "PUT", base+"/chunk/"+sha, bytes.NewReader(data))
		if err != nil {
			return err
		}
		req.Header.Set("X-Sfs-Codec", "1") // already encoded (bare = did not compress)
		resp, err := s.hc.Do(req)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode/100 == 2 {
				s.bytesSent.Add(int64(len(data)))
				s.lastPut.Store(time.Now().UnixNano())
				return nil
			}
			if resp.StatusCode == http.StatusInsufficientStorage {
				return fmt.Errorf("PUT chunk %s: %w", sha, errNoSpace)
			}
			err = fmt.Errorf("PUT chunk %s: HTTP %d", sha, resp.StatusCode)
		}
		lastErr = err
		time.Sleep(time.Duration(try+1) * 50 * time.Millisecond)
	}
	return lastErr
}

// uploadFile chunks f (fixed ChunkSize), uploads the chunks the store lacks
// (8-wide) and returns the chunk list.
func (s *store) uploadFile(ctx context.Context, f *os.File, size int64) ([]string, error) {
	n := int((size + wire.ChunkSize - 1) / wire.ChunkSize)
	shas := make([]string, n)
	buf := make([]byte, wire.ChunkSize)
	for i := 0; i < n; i++ {
		ln := int64(wire.ChunkSize)
		if rem := size - int64(i)*wire.ChunkSize; rem < ln {
			ln = rem
		}
		if _, err := f.ReadAt(buf[:ln], int64(i)*wire.ChunkSize); err != nil && err != io.EOF {
			return nil, err
		}
		shas[i] = shaHex(buf[:ln])
	}
	miss, err := s.missing(ctx, shas)
	if err != nil {
		return nil, err
	}
	need := map[string]bool{}
	for _, m := range miss {
		need[m] = true
	}
	type job struct {
		i   int
		sha string
	}
	jobs := make(chan job)
	var wg sync.WaitGroup
	var errMu sync.Mutex
	var firstErr error
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			b := make([]byte, wire.ChunkSize)
			for j := range jobs {
				ln := int64(wire.ChunkSize)
				if rem := size - int64(j.i)*wire.ChunkSize; rem < ln {
					ln = rem
				}
				_, err := f.ReadAt(b[:ln], int64(j.i)*wire.ChunkSize)
				if err == nil || err == io.EOF {
					if shaHex(b[:ln]) != j.sha {
						err = fmt.Errorf("file changed during upload")
					} else {
						err = s.putChunk(ctx, j.sha, b[:ln])
					}
				}
				if err != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					errMu.Unlock()
				}
			}
		}()
	}
	for i, sha := range shas {
		if need[sha] {
			need[sha] = false
			jobs <- job{i, sha}
		}
	}
	close(jobs)
	wg.Wait()
	return shas, firstErr
}

// fetchInto writes the chunks' content into fd at their offsets (8-wide).
// Every chunk but the last is ChunkSize bytes (fixed chunking).
func (s *store) fetchInto(ctx context.Context, fd *os.File, chunks []string) (int64, error) {
	if len(chunks) == 1 {
		b, err := s.getChunk(ctx, chunks[0])
		if err != nil {
			return 0, err
		}
		_, err = fd.WriteAt(b, 0)
		return int64(len(b)), err
	}
	var total atomic.Int64
	idx := make(chan int)
	var wg sync.WaitGroup
	var errMu sync.Mutex
	var firstErr error
	for w := 0; w < 8; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range idx {
				b, err := s.getChunk(ctx, chunks[i])
				if err == nil && i < len(chunks)-1 && len(b) != wire.ChunkSize {
					err = fmt.Errorf("chunk %d of %d has %d bytes", i, len(chunks), len(b))
				}
				if err == nil {
					_, err = fd.WriteAt(b, int64(i)*wire.ChunkSize)
					total.Add(int64(len(b)))
				}
				if err != nil {
					errMu.Lock()
					if firstErr == nil {
						firstErr = err
					}
					errMu.Unlock()
				}
			}
		}()
	}
	for i := range chunks {
		idx <- i
	}
	close(idx)
	wg.Wait()
	return total.Load(), firstErr
}

// putWidth: chunk PUTs one upload keeps in flight (the transport's
// MaxConnsPerHost). With -durability s3 or peer a PUT is answered only once
// the chunk is in S3 or on the second metad, ~60 ms for 1 MiB, so 8 in
// flight capped an fsync near 80 MiB/s; 64 keep S3 at its aggregate rate.
const putWidth = 64
