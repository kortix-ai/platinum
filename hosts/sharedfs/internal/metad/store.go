package metad

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// ChunkStore: content-addressed chunks on local NVMe, optionally a cache in
// front of S3.
//
//   - PUT: durable locally (file + dir fsync), then on the peer (if any);
//     with -durability s3 also in S3 before the reply. Otherwise S3 is
//     write-behind.
//   - Write-behind queue is persistent by construction: a chunk file with
//     mode 0644 is not yet confirmed in S3, 0444 is. On start every 0644
//     file is queued again. Uploads are create-only (If-None-Match: *), 412
//     counts as success, ≤64 in flight. A chunk leaves the queue only once
//     S3 has it: every failure (any status, a local read error) puts it back
//     after a capped backoff, without holding an uploader. A chunk that keeps
//     failing (a non-transient answer, or stuckAfter attempts) is "stuck":
//     counted in /stats (s3_stuck) and listed with its last error at
//     GET /chunks/s3status, and still retried.
//   - Reads: local → peer → S3 (and fill local, already confirmed).
//   - The local store is an LRU cache bounded by -cache-max; only confirmed
//     chunks are ever evicted.
type ChunkStore struct {
	dir    string
	disk   diskState
	fsync  bool
	peer   string
	client *http.Client
	tmp    atomic.Uint64

	s3         *S3
	durability string // node | peer | s3
	cacheMax   int64

	mu      sync.Mutex
	ents    map[string]*centry
	used    int64
	queued  map[string]bool
	upq     chan string
	started bool
	ups     map[string]*upState // chunks with at least one failed upload
	quit    <-chan struct{}

	puts, peerPuts, peerFails, gets, peerGets                         atomic.Int64
	s3Puts, s3PutBytes, s3Retries, s3Gets, s3GetBytes, evicts, s3Errs atomic.Int64
	pending, stuck                                                    atomic.Int64

	// dirErr: chunk dirs whose fsync failed (mu). A failed fsync may drop
	// the dir's unsynced entries and a later fsync returning 0 does not mean
	// they were written, so every later put into that dir fails with the
	// first error (the rename it covered may be gone). Never cleared while
	// the process runs.
	dirErr  map[string]error
	syncDir func(*os.File) error // tests only: replaces (*os.File).Sync for dirs
}

// upState: the failed upload attempts of one queued chunk.
type upState struct {
	attempts int
	lastErr  string
	first    time.Time
	stuck    bool
}

// stuckAfter: failed attempts after which a chunk counts as stuck even if
// every answer looked transient (≈ 2.5 min of backoff).
const stuckAfter = 12

type centry struct {
	size      int64
	atime     int64
	confirmed bool
}

var ErrNotFound = errors.New("not found")

func NewChunkStore(dir string, fsync bool, peer string) (*ChunkStore, error) {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	// the real path: the startup scan walks it, and a walk does not
	// descend into a symlinked root (its chunks would be neither counted
	// nor re-queued for upload)
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	if real != dir {
		log.Printf("metad chunks: %s is %s", dir, real)
	}
	dir = real
	if free, total, err := statfsDir(dir); err == nil {
		log.Printf("metad chunks: dir %s, %s free of %s (new chunks refused below %s)", dir, gib(free), gib(total), gib(diskReserve(total)))
	}
	d := "node"
	if peer != "" {
		d = "peer"
	}
	return &ChunkStore{dir: dir, fsync: fsync, peer: strings.TrimRight(peer, "/"), durability: d,
		ents: map[string]*centry{}, queued: map[string]bool{}, ups: map[string]*upState{},
		client: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{
			MaxIdleConnsPerHost: 64, IdleConnTimeout: 90 * time.Second}}}, nil
}

// EnableS3 turns on the S3 tier: scans the store, re-queues unconfirmed
// chunks, starts uploaders and the evictor.
func (s *ChunkStore) EnableS3(c *S3, durability string, cacheMax int64, quit <-chan struct{}) error {
	if durability == "" {
		durability = "node"
		if s.peer != "" {
			durability = "peer"
		}
	}
	if durability == "peer" && s.peer == "" {
		return errors.New("-durability peer needs -peer")
	}
	s.s3, s.durability, s.cacheMax, s.quit = c, durability, cacheMax, quit
	s.upq = make(chan string, 1<<20)
	n, unconf, err := s.scan()
	if err != nil {
		return err
	}
	log.Printf("metad chunks: s3 tier on bucket=%s endpoint=%s durability=%s cache_max=%d; local %d chunks, %d pending upload",
		c.Bucket, c.Endpoint, durability, cacheMax, n, unconf)
	for i := 0; i < 64; i++ {
		go s.uploader(quit)
	}
	go s.housekeeper(quit)
	return nil
}

func (s *ChunkStore) scan() (int, int, error) {
	n, unconf := 0, 0
	err := filepath.WalkDir(s.dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		name := d.Name()
		if validSha(name) && p != s.path(name) {
			return nil // not ours (e.g. another store nested under this dir)
		}
		if !validSha(name) {
			if strings.Contains(name, ".tmp") {
				os.Remove(p)
			}
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		conf := fi.Mode().Perm()&0o200 == 0
		s.mu.Lock()
		s.ents[name] = &centry{size: fi.Size(), atime: fi.ModTime().UnixNano(), confirmed: conf}
		s.used += fi.Size()
		s.mu.Unlock()
		n++
		if !conf {
			unconf++
			s.enqueue(name)
		}
		return nil
	})
	return n, unconf, err
}

func (s *ChunkStore) enqueue(sha string) {
	if s.s3 == nil {
		return
	}
	s.mu.Lock()
	if s.queued[sha] {
		s.mu.Unlock()
		return
	}
	s.queued[sha] = true
	s.mu.Unlock()
	s.pending.Add(1)
	select {
	case s.upq <- sha:
	default: // queue full: the housekeeper's rescan picks it up (file is still 0644)
		s.mu.Lock()
		delete(s.queued, sha)
		s.mu.Unlock()
		s.pending.Add(-1)
	}
}

func backoff(i int) time.Duration {
	d := 100 * time.Millisecond << uint(min(i, 8))
	if d > 30*time.Second {
		d = 30 * time.Second
	}
	return d
}

// uploadRetry uploads until success (or deadline, if set).
func (s *ChunkStore) uploadRetry(sha string, data []byte, deadline time.Time) error {
	for i := 0; ; i++ {
		err := s.s3.PutChunk(sha, data)
		if err == nil {
			s.s3Puts.Add(1)
			s.s3PutBytes.Add(int64(len(data)))
			return nil
		}
		s.s3Errs.Add(1)
		if !retryable(err) {
			return err
		}
		s.s3Retries.Add(1)
		if !deadline.IsZero() && time.Now().Add(backoff(i)).After(deadline) {
			return err
		}
		time.Sleep(backoff(i))
	}
}

func (s *ChunkStore) uploader(quit <-chan struct{}) {
	for {
		var sha string
		select {
		case sha = <-s.upq:
		case <-quit:
			return
		}
		s.uploadOne(sha)
	}
}

// uploadOne makes one attempt; on failure the chunk stays queued and is
// handed back to the uploaders after a backoff.
func (s *ChunkStore) uploadOne(sha string) {
	data, err := os.ReadFile(s.path(sha))
	if err == nil && !verifies(sha, data) {
		err = errors.New("local copy does not verify")
	}
	if err == nil {
		if err = s.s3.PutChunk(sha, data); err == nil {
			s.s3Puts.Add(1)
			s.s3PutBytes.Add(int64(len(data)))
		} else {
			s.s3Errs.Add(1)
		}
	}
	s.mu.Lock()
	st := s.ups[sha]
	if err == nil {
		delete(s.ups, sha)
		delete(s.queued, sha)
		s.mu.Unlock()
		if st != nil && st.stuck {
			s.stuck.Add(-1)
			log.Printf("metad chunks: s3 upload %s recovered after %d failed attempts", sha[:12], st.attempts)
		}
		s.confirm(sha)
		s.pending.Add(-1)
		return
	}
	if st == nil {
		st = &upState{first: time.Now()}
		s.ups[sha] = st
	}
	st.attempts++
	st.lastErr = err.Error()
	becameStuck := !st.stuck && (st.attempts >= stuckAfter || !retryable(err))
	if becameStuck {
		st.stuck = true
	}
	n := st.attempts
	s.mu.Unlock()
	s.s3Retries.Add(1)
	if becameStuck {
		s.stuck.Add(1)
		log.Printf("metad chunks: s3 upload %s stuck after %d attempts (still retrying): %v", sha[:12], n, err)
	}
	time.AfterFunc(backoff(n-1), func() {
		select {
		case s.upq <- sha:
		case <-s.quit:
		}
	})
}

// UploadStuck: one chunk the write-behind queue has not managed to store.
type UploadStuck struct {
	Sha      string    `json:"sha"`
	Attempts int       `json:"attempts"`
	LastErr  string    `json:"last_error"`
	Since    time.Time `json:"since"`
}

// S3Status: the write-behind queue's state; stuck chunks (at most limit
// listed, oldest first) are still being retried.
func (s *ChunkStore) S3Status(limit int) map[string]any {
	s.mu.Lock()
	var list []UploadStuck
	failing := 0
	for sha, st := range s.ups {
		failing++
		if st.stuck {
			list = append(list, UploadStuck{sha, st.attempts, st.lastErr, st.first})
		}
	}
	unconf := 0
	for _, e := range s.ents {
		if !e.confirmed {
			unconf++
		}
	}
	s.mu.Unlock()
	sort.Slice(list, func(i, j int) bool { return list[i].Since.Before(list[j].Since) })
	n := len(list)
	if limit > 0 && len(list) > limit {
		list = list[:limit]
	}
	return map[string]any{"enabled": s.s3 != nil, "pending": s.pending.Load(), "unconfirmed": unconf,
		"failing": failing, "stuck": n, "stuck_chunks": list}
}

func (s *ChunkStore) confirm(sha string) {
	os.Chmod(s.path(sha), 0o444)
	s.mu.Lock()
	if e := s.ents[sha]; e != nil {
		e.confirmed = true
	}
	s.mu.Unlock()
}

// housekeeper: evict over cache-max; re-queue unconfirmed chunks the queue dropped.
func (s *ChunkStore) housekeeper(quit <-chan struct{}) {
	t := time.NewTicker(time.Second)
	defer t.Stop()
	for n := 0; ; n++ {
		select {
		case <-t.C:
		case <-quit:
			return
		}
		if s.cacheMax > 0 {
			s.evict(s.cacheMax * 9 / 10)
		}
		s.relieveDisk()
		if n%60 == 59 {
			var redo []string
			s.mu.Lock()
			for sha, e := range s.ents {
				if !e.confirmed && !s.queued[sha] {
					redo = append(redo, sha)
				}
			}
			s.mu.Unlock()
			for _, sha := range redo {
				s.enqueue(sha)
			}
		}
	}
}

// evict removes least-recently-used confirmed chunks until used ≤ target.
func (s *ChunkStore) evict(target int64) int {
	s.mu.Lock()
	if s.used <= target && target > 0 {
		s.mu.Unlock()
		return 0
	}
	type kv struct {
		sha string
		e   *centry
	}
	var cs []kv
	for sha, e := range s.ents {
		if e.confirmed {
			cs = append(cs, kv{sha, e})
		}
	}
	sort.Slice(cs, func(i, j int) bool { return cs[i].e.atime < cs[j].e.atime })
	var victims []kv
	used := s.used
	for _, c := range cs {
		if used <= target {
			break
		}
		victims = append(victims, c)
		used -= c.e.size
		delete(s.ents, c.sha)
	}
	s.used = used
	s.mu.Unlock()
	for _, v := range victims {
		os.Remove(s.path(v.sha))
	}
	s.evicts.Add(int64(len(victims)))
	return len(victims)
}

// DropCache evicts every chunk already confirmed in S3 (cold-read tests).
func (s *ChunkStore) DropCache() int {
	if s.s3 == nil {
		return 0
	}
	return s.evict(-1)
}

func validSha(s string) bool {
	if len(s) != 64 {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

// verifies: the stored object (bare or enveloped) decodes to bytes named sha.
func verifies(sha string, stored []byte) bool {
	_, err := dedupe.Verify(sha, stored)
	return err == nil
}

// GetRaw returns the verified raw bytes of a chunk (any tier).
func (s *ChunkStore) GetRaw(sha string) ([]byte, error) {
	b, err := s.getAny(sha)
	if err != nil {
		return nil, err
	}
	return dedupe.Verify(sha, b)
}

// putRaw stores raw bytes (encoded) with full durability: metad's own
// chunks (truncate tails, inline-to-chunk), allowed into the reserve.
func (s *ChunkStore) putRaw(sha string, raw []byte) error {
	return s.putReplicatedR(sha, dedupe.Encode(raw), true)
}

func shaHex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func (s *ChunkStore) Durability() string { return s.durability }

func (s *ChunkStore) path(sha string) string { return filepath.Join(s.dir, sha[:2], sha) }

func (s *ChunkStore) Has(sha string) bool {
	if !validSha(sha) {
		return false
	}
	_, err := os.Stat(s.path(sha))
	return err == nil
}

func (s *ChunkStore) touch(sha string) {
	s.mu.Lock()
	if e := s.ents[sha]; e != nil {
		e.atime = time.Now().UnixNano()
	}
	s.mu.Unlock()
}

func (s *ChunkStore) Get(sha string) ([]byte, error) {
	if !validSha(sha) {
		return nil, ErrNotFound
	}
	b, err := os.ReadFile(s.path(sha))
	if errors.Is(err, os.ErrNotExist) {
		return nil, ErrNotFound
	}
	if err == nil {
		s.gets.Add(1)
		s.touch(sha)
	}
	return b, err
}

// failedDir: the sticky fsync error of a chunk dir, or nil.
func (s *ChunkStore) failedDir(dir string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dirErr[dir]
}

// putLocal stores a chunk durably on this node (idempotent). confirmed: it
// came from S3, nothing to upload.
func (s *ChunkStore) putLocal(sha string, data []byte) error { return s.putLocalC(sha, data, false) }

func (s *ChunkStore) putLocalC(sha string, data []byte, confirmed bool) error {
	return s.putLocalR(sha, data, confirmed, false)
}

// putLocalR: inReserve lets the write use the free-space reserve (metad's
// own small chunks, e.g. the tail of a truncate: refusing those fails the
// very ops that free space).
func (s *ChunkStore) putLocalR(sha string, data []byte, confirmed, inReserve bool) error {
	if !validSha(sha) {
		return fmt.Errorf("bad sha %q", sha)
	}
	p := s.path(sha)
	dir := filepath.Dir(p)
	if err := s.failedDir(dir); err != nil {
		return err
	}
	if _, err := os.Stat(p); err == nil {
		return nil
	}
	if !inReserve && s.diskLow() {
		return ErrDiskLow
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp%d.%d", p, os.Getpid(), s.tmp.Add(1))
	mode := os.FileMode(0o644)
	if confirmed {
		mode = 0o444
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil && s.fsync && !confirmed {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, p)
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if s.fsync && !confirmed {
		if d, err := os.Open(dir); err == nil {
			if s.syncDir != nil {
				err = s.syncDir(d)
			} else {
				err = d.Sync()
			}
			d.Close()
			if err != nil {
				s.mu.Lock()
				if s.dirErr == nil {
					s.dirErr = map[string]error{}
				}
				if s.dirErr[dir] == nil {
					s.dirErr[dir] = fmt.Errorf("chunk dir %s: fsync failed: %w", dir, err)
				}
				err = s.dirErr[dir]
				s.mu.Unlock()
				return err
			}
		}
	}
	s.mu.Lock()
	if s.ents[sha] == nil {
		s.ents[sha] = &centry{size: int64(len(data)), atime: time.Now().UnixNano(), confirmed: confirmed}
		s.used += int64(len(data))
	}
	s.mu.Unlock()
	s.puts.Add(1)
	if !confirmed && s.s3 != nil && s.durability != "s3" {
		s.enqueue(sha)
	}
	return nil
}

// putReplicated stores locally, on the peer, and (durability s3) in S3,
// before returning.
func (s *ChunkStore) putReplicated(sha string, data []byte) error {
	return s.putReplicatedR(sha, data, false)
}

func (s *ChunkStore) putReplicatedR(sha string, data []byte, inReserve bool) error {
	if err := s.putLocalR(sha, data, false, inReserve); err != nil {
		return err
	}
	if s.peer != "" {
		req, _ := http.NewRequest(http.MethodPut, s.peer+"/chunk/"+sha, bytes.NewReader(data))
		req.Header.Set("X-Sfs-Replica", "1")
		resp, err := s.client.Do(req)
		if err != nil {
			s.peerFails.Add(1)
			return fmt.Errorf("peer put: %w", err)
		}
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if resp.StatusCode == http.StatusInsufficientStorage {
			s.peerFails.Add(1)
			return fmt.Errorf("peer put: %w", ErrDiskLow)
		}
		if resp.StatusCode/100 != 2 {
			s.peerFails.Add(1)
			return fmt.Errorf("peer put: %s", resp.Status)
		}
		s.peerPuts.Add(1)
	}
	if s.s3 != nil && s.durability == "s3" {
		s.mu.Lock()
		conf := s.ents[sha] != nil && s.ents[sha].confirmed
		s.mu.Unlock()
		if !conf {
			if err := s.uploadRetry(sha, data, time.Now().Add(60*time.Second)); err != nil {
				return fmt.Errorf("s3 put: %w", err)
			}
			s.confirm(sha)
		}
	}
	return nil
}

// getAny reads locally, falling back to the peer, then S3 (filling local).
func (s *ChunkStore) getAny(sha string) ([]byte, error) {
	b, err := s.Get(sha)
	if err == nil || !errors.Is(err, ErrNotFound) {
		return b, err
	}
	if s.peer != "" {
		if b, err := s.peerGet(sha); err == nil {
			s.peerGets.Add(1)
			s.putLocal(sha, b)
			return b, nil
		}
	}
	if s.s3 != nil {
		var err error
		for i := 0; i < 5; i++ {
			if b, err = s.s3.GetChunk(sha); err == nil || !retryable(err) {
				break
			}
			time.Sleep(backoff(i))
		}
		if err != nil {
			return nil, err
		}
		if !verifies(sha, b) {
			return nil, errors.New("s3 returned bad chunk")
		}
		s.s3Gets.Add(1)
		s.s3GetBytes.Add(int64(len(b)))
		s.putLocalC(sha, b, true)
		return b, nil
	}
	return nil, ErrNotFound
}

func (s *ChunkStore) peerGet(sha string) ([]byte, error) {
	resp, err := s.client.Get(s.peer + "/chunk/" + sha + "?local=1")
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, ErrNotFound
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, err
	}
	if !verifies(sha, b) {
		return nil, errors.New("peer returned bad chunk")
	}
	return b, nil
}

func (s *ChunkStore) Stats() map[string]int64 {
	s.mu.Lock()
	used, n := s.used, int64(len(s.ents))
	s.mu.Unlock()
	low := int64(0)
	if s.diskLow() {
		low = 1
	}
	return map[string]int64{"puts": s.puts.Load(), "peer_puts": s.peerPuts.Load(), "peer_fails": s.peerFails.Load(),
		// the chunk dir's disk: alerting warns before the reserve refuses new chunks (disk_low 1)
		"disk_free": int64(s.disk.free.Load()), "disk_total": int64(s.disk.total.Load()), "disk_low": low,
		"peer_gets": s.peerGets.Load(), "local_gets": s.gets.Load(), "local_bytes": used, "local_chunks": n,
		"cache_max": s.cacheMax, "s3_pending": s.pending.Load(), "s3_stuck": s.stuck.Load(), "s3_puts": s.s3Puts.Load(), "s3_put_bytes": s.s3PutBytes.Load(),
		"s3_retries": s.s3Retries.Load(), "s3_hedges": s3Hedges.Load(), "s3_errors": s.s3Errs.Load(), "s3_gets": s.s3Gets.Load(),
		"s3_get_bytes": s.s3GetBytes.Load(), "evictions": s.evicts.Load()}
}
