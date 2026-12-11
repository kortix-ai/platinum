package metad

import (
	"crypto/sha256"
	"crypto/tls"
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
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/pagecache"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// ChunkStore: content-addressed chunks on local NVMe, optionally a cache in
// front of S3, where chunks are stored in volume format 2 (fmt2.go,
// packer.go).
//
//   - PUT: durable locally (file + dir fsync) and on the peer (if any; the
//     peer's copy streams beside the local one, pair.go); with -durability
//     s3 also in S3 before the reply. Otherwise S3 is write-behind. One node
//     of a peer pair uploads each chunk (pair.go).
//   - Write-behind queue is persistent by construction: a chunk file with
//     mode 0644 is not yet confirmed in S3, 0444 is. On start every 0644
//     file is queued again. Packer workers store queued chunks a batch at
//     a time (packer.go); PUTs are create-only (If-None-Match: *), 412
//     counts as success. A chunk leaves the queue only once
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
	// peerTLS: the pinned config an https:// peer is verified against
	// (sfstls); org stores copy it from the base store
	peerTLS *tls.Config
	auth    func() string // the credential replica requests to the peer carry (Server.peerCred); nil = none
	link    *peerLink     // the peer's state, shared by this node's stores (peerdown.go); nil: no peer
	tmp     atomic.Uint64

	s3         *S3
	durability string // node | peer | s3
	cacheMax   int64

	// format 2 tier (fmt2.go, recipes.go): the caches of recipes and
	// frames, the piece catalog, and the objects claimed recently
	recipes recipeCache
	catalog pieceCatalog
	known   knownSet
	frames  frameCache
	ra      readAhead               // one GET per frame in flight, read-ahead along packs (readahead.go)
	fa      fileAheader             // read-ahead along a file's chunk list (fileahead.go)
	waiters map[string][]chan error // -durability s3: PUTs waiting on their upload

	// org stores (orgstore.go): the org this store holds ("" = the base
	// store), the base store an org store falls back to for chunks stored
	// before orgs, and the group sharing the cache budget
	org    string
	legacy *ChunkStore
	group  *orgStores

	mu      sync.Mutex
	ents    map[string]*centry
	used    int64
	queued  map[string]bool
	upq     chan string
	started bool
	ups     map[string]*upState // chunks with at least one failed upload
	quit    <-chan struct{}
	// fresh: what queued uploads' PUTs kept of them (fresh.go)
	fresh      map[string]*freshChunk
	freshBytes int64
	// pair (pair.go): chunks waiting for the peer's upload, and chunks
	// whose upload here first claims a copy already in S3
	pairWaits  map[string]*pairWait
	claimFirst map[string]bool
	pairDue    time.Time // no deferred chunk is due before this (mu)
	pairDown   time.Time // since when the peer's answers fail (zero: they do not; pairChecker only)

	puts, peerPuts, peerFails, gets, peerGets                         atomic.Int64
	s3Puts, s3PutBytes, s3Retries, s3Gets, s3GetBytes, evicts, s3Errs atomic.Int64
	pending, stuck                                                    atomic.Int64
	packPuts, recipePuts, recipeGets, packGets, looseGets             atomic.Int64
	dedupeChunks, newPieceBytes, claims, refreshes, restored          atomic.Int64
	rewrites, unconfirmed, legacyReads, adopted                       atomic.Int64

	// arriving: durable (-durability s3) PUTs on their way to the upload
	// queue (body arriving, local copy being stored): a filling batch
	// waits for them, since they would share its pack (packer.go batcher)
	arriving atomic.Int64
	// fillWaits: upload batches sent because their fill time ran out
	fillWaits atomic.Int64
	// deltas: chunks stored from delta PUTs (delta.go); deltaHits: of
	// those, bases found in memory; deltaRefused: deltas answered 409
	deltas, deltaHits, deltaRefused atomic.Int64
	// overlapped: durable PUTs whose local store ran beside their upload
	// (putOverlapped)
	overlapped atomic.Int64
	// cutReuse: delta chunks cut by reusing their base's pieces (reuseCuts)
	cutReuse atomic.Int64
	// pair (pair.go): replica copies streamed, streamed copies that failed
	// (sent again after the local store), deferred chunks confirmed by the
	// peer's upload, taken over (uploaded here), found already in S3 by
	// the claim first, and failed questions to the peer
	pairStreamed, pairStreamFails, pairConfirmed, pairTaken, pairClaimed, pairErrs atomic.Int64
	// acked: chunks whose PUTs this store answered lately, for lease
	// batches that wait for them (chunkwait.go)
	acked ackSet
	// needWaits: batches that waited for their chunks (any time);
	// needSlow: of those, ones taken out of their transaction to wait
	needWaits, needSlow atomic.Int64

	// dirErr: chunk dirs whose fsync failed (mu). A failed fsync may drop
	// the dir's unsynced entries and a later fsync returning 0 does not mean
	// they were written, so every later put into that dir fails with the
	// first error (the rename it covered may be gone). Never cleared while
	// the process runs.
	dirErr  map[string]error
	syncDir func(*os.File) error           // tests only: replaces (*os.File).Sync for dirs
	openDir func(string) (*os.File, error) // tests only: replaces os.Open for dirs
	// publishing: the chunks a put is storing now (mu), closed when it is
	// done. A second put of the same chunk waits, so it cannot see the
	// renamed file and ack before the dir entry is durable.
	publishing map[string]chan struct{}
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
	conf      int64 // unix ns the copy was last known to be in S3 (the file's mtime once confirmed)
	put       int64 // unix ns this process stored it (its bytes checked against the name then)
}

// verifiedRecently: the chunk's local copy was written by this process, its
// bytes checked against its name, within the last minute.
func (s *ChunkStore) verifiedRecently(sha string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.ents[sha]
	return e != nil && e.put != 0 && time.Now().UnixNano()-e.put < int64(time.Minute)
}

var ErrNotFound = errors.New("not found")

func NewChunkStore(dir string, fsync bool, peer string) (*ChunkStore, error) {
	return newChunkStore(dir, fsync, peer, nil)
}

// newChunkStore is NewChunkStore whose peer requests (replica copies, reads,
// the down prober) are verified against peerTLS when the peer is https://.
func newChunkStore(dir string, fsync bool, peer string, peerTLS *tls.Config) (*ChunkStore, error) {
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
	s := &ChunkStore{dir: dir, fsync: fsync, peer: strings.TrimRight(peer, "/"), durability: d,
		ents: map[string]*centry{}, queued: map[string]bool{}, ups: map[string]*upState{}, waiters: map[string][]chan error{},
		client: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{DialContext: peerDialer(),
			MaxIdleConnsPerHost: 64, IdleConnTimeout: 90 * time.Second, TLSClientConfig: peerTLS, TLSHandshakeTimeout: peerDial.get()}},
		peerTLS: peerTLS}
	if s.peer != "" {
		s.link = newPeerLink(s.peer, peerTLS)
	}
	return s, nil
}

// EnableS3 turns on the S3 tier: scans the store, re-queues unconfirmed
// chunks, starts uploaders and the evictor.
func (s *ChunkStore) EnableS3(c *S3, durability string, cacheMax int64, quit <-chan struct{}) error {
	return s.enableS3(c, durability, cacheMax, quit, 1<<20)
}

func (s *ChunkStore) enableS3(c *S3, durability string, cacheMax int64, quit <-chan struct{}, queue int) error {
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
	s.upq = make(chan string, queue)
	n, unconf, err := s.scan()
	if err != nil {
		return err
	}
	log.Printf("metad chunks: s3 tier (format 2) on bucket=%s endpoint=%s root=%q durability=%s cache_max=%d; local %d chunks, %d pending upload",
		c.Bucket, c.Endpoint, c.Prefix, durability, cacheMax, n, unconf)
	go s.batcher(quit)
	go s.housekeeper(quit)
	if s.peer != "" {
		s.link.join(s)
		go s.pairChecker(quit)
	}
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
		if conf {
			s.ents[name].conf = fi.ModTime().UnixNano()
		}
		s.addUsed(fi.Size())
		s.mu.Unlock()
		n++
		if !conf {
			unconf++
			if s.peer != "" {
				// the peer may have stored it in S3 already (pair.go)
				s.mu.Lock()
				if s.claimFirst == nil {
					s.claimFirst = map[string]bool{}
				}
				s.claimFirst[name] = true
				s.mu.Unlock()
			}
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
	s.undeferLocked(sha) // uploaded here after all (pair.go)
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

func (s *ChunkStore) confirm(sha string) { s.confirmAt(sha, time.Now()) }

// confirmAt marks the local copy as in S3 since at; false: no such copy.
func (s *ChunkStore) confirmAt(sha string, at time.Time) bool {
	p := s.path(sha)
	os.Chmod(p, 0o444)
	os.Chtimes(p, at, at)
	s.mu.Lock()
	defer s.mu.Unlock()
	e := s.ents[sha]
	if e != nil {
		e.confirmed, e.conf = true, at.UnixNano()
	}
	return e != nil
}

// unconfirm: a local copy the S3 tier turns out not to hold (the sweep
// deleted it) goes back in the upload queue instead of being evicted.
func (s *ChunkStore) unconfirm(sha string) {
	s.mu.Lock()
	e := s.ents[sha]
	if e == nil || !e.confirmed {
		s.mu.Unlock()
		return
	}
	e.confirmed = false
	s.mu.Unlock()
	os.Chmod(s.path(sha), 0o644)
	s.unconfirmed.Add(1)
	s.enqueue(sha)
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
			if t := s.evictTarget(s.cacheMax * 9 / 10); t >= -1 {
				s.evict(t)
			}
		}
		s.relieveDisk()
		if n%60 == 59 {
			var redo []string
			s.mu.Lock()
			for sha, e := range s.ents {
				if !e.confirmed && !s.queued[sha] && s.pairWaits[sha] == nil {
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
	s.addUsed(used - s.used)
	s.mu.Unlock()
	for _, v := range victims {
		os.Remove(s.path(v.sha))
	}
	s.evicts.Add(int64(len(victims)))
	return len(victims)
}

// DropCache evicts every chunk already confirmed in S3 (cold-read tests),
// and the frame cache; recipes too when asked.
func (s *ChunkStore) DropCache(recipes bool) int {
	if s.s3 == nil {
		return 0
	}
	s.frames.clear()
	if recipes { // and the recipes, pack footers and read positions: a fresh metad
		s.recipes.clear()
		s.fa.mu.Lock()
		s.fa.pos = nil
		s.fa.mu.Unlock()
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
	stored := dedupe.Encode(raw)
	return s.putReplicatedF(sha, stored, true, &freshChunk{raw: raw, bare: len(stored) == len(raw)})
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
	return s.putLocalF(sha, data, confirmed, inReserve, nil)
}

// putLocalF: fc (nil: none) is what the PUT learned of a chunk it stores
// new, kept for its upload (fresh.go).
func (s *ChunkStore) putLocalF(sha string, data []byte, confirmed, inReserve bool, fc *freshChunk) error {
	return s.putLocalD(sha, data, confirmed, inReserve, fc, false)
}

// putLocalD: deferUp leaves a chunk stored new here for the peer to upload
// (pair.go): it is neither kept fresh nor queued, unless too many wait.
func (s *ChunkStore) putLocalD(sha string, data []byte, confirmed, inReserve bool, fc *freshChunk, deferUp bool) error {
	return s.putLocalP(sha, data, confirmed, inReserve, fc, deferUp, pairFirstCheck.get())
}

// putLocalP: putLocalD whose deferred chunk is first asked about after ask.
func (s *ChunkStore) putLocalP(sha string, data []byte, confirmed, inReserve bool, fc *freshChunk, deferUp bool, ask time.Duration) error {
	if !validSha(sha) {
		return fmt.Errorf("bad sha %q", sha)
	}
	p := s.path(sha)
	dir := filepath.Dir(p)
	defer s.publish(sha)()
	if err := s.failedDir(dir); err != nil {
		return err
	}
	if _, err := os.Stat(p); err == nil {
		if !confirmed && s.s3 != nil {
			// a writer stores what this store already holds (as S3-confirmed,
			// perhaps long ago): claim it as /chunks/missing would
			if _, err := s.Missing([]string{sha}); err != nil {
				return err
			}
		}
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
	if err == nil {
		// stored for durability and the S3 upload (which takes the PUT's
		// copy, fresh.go), read back rarely and then cached by that read:
		// the write leaves no page cache in this process's cgroup (a bulk
		// copy passed every byte through it; pagecache)
		pagecache.Drop(f, 0, 0)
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
		if err := s.syncChunkDir(dir); err != nil {
			if s.failedDir(dir) == nil {
				os.Remove(p) // the dir was not opened: undo the rename
			}
			return err
		}
	}
	s.mu.Lock()
	if s.ents[sha] == nil {
		now := time.Now().UnixNano()
		s.ents[sha] = &centry{size: int64(len(data)), atime: now, confirmed: confirmed, put: now}
		s.addUsed(int64(len(data)))
	}
	s.mu.Unlock()
	s.puts.Add(1)
	if confirmed || s.s3 == nil || deferUp && s.deferUpload(sha, ask) {
		return nil
	}
	if fc != nil {
		s.addFresh(sha, fc)
	}
	if s.durability != "s3" {
		s.enqueue(sha)
	}
	return nil
}

// publish waits until no other put is storing sha, then marks this one as
// storing it; the func it returns ends that.
func (s *ChunkStore) publish(sha string) func() {
	for {
		s.mu.Lock()
		ch := s.publishing[sha]
		if ch == nil {
			if s.publishing == nil {
				s.publishing = map[string]chan struct{}{}
			}
			done := make(chan struct{})
			s.publishing[sha] = done
			s.mu.Unlock()
			return func() {
				s.mu.Lock()
				delete(s.publishing, sha)
				s.mu.Unlock()
				close(done)
			}
		}
		s.mu.Unlock()
		<-ch
	}
}

// syncChunkDir makes a rename into dir durable. A dir that cannot be
// opened fails the put (and the rename is undone, so a retry stores the
// chunk again rather than finding the file and acking it). A failed fsync
// is sticky for the dir (dirErr).
func (s *ChunkStore) syncChunkDir(dir string) error {
	open := os.Open
	if s.openDir != nil {
		open = s.openDir
	}
	d, err := open(dir)
	if err != nil {
		return fmt.Errorf("chunk dir %s: open for fsync: %w", dir, err)
	}
	if s.syncDir != nil {
		err = s.syncDir(d)
	} else {
		err = d.Sync()
	}
	d.Close()
	if err == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.dirErr == nil {
		s.dirErr = map[string]error{}
	}
	if s.dirErr[dir] == nil {
		s.dirErr[dir] = fmt.Errorf("chunk dir %s: fsync failed: %w", dir, err)
	}
	return s.dirErr[dir]
}

// putReplicated stores locally, on the peer, and (durability s3) in S3,
// before returning.
func (s *ChunkStore) putReplicated(sha string, data []byte) error {
	return s.putReplicatedF(sha, data, false, nil)
}

func (s *ChunkStore) putReplicatedF(sha string, data []byte, inReserve bool, fc *freshChunk) error {
	arrived := s.arrival()
	defer arrived()
	return s.putReplicatedA(sha, data, inReserve, fc, arrived)
}

// arrival counts a durable PUT on its way to the upload queue (arriving)
// until the func it returns is called (idempotent; a no-op unless
// -durability s3).
func (s *ChunkStore) arrival() func() {
	if s.s3 == nil || s.durability != "s3" {
		return func() {}
	}
	s.arriving.Add(1)
	var once sync.Once
	return func() { once.Do(func() { s.arriving.Add(-1) }) }
}

// putReplicatedA: putReplicatedF counted by arrived (arrival).
func (s *ChunkStore) putReplicatedA(sha string, data []byte, inReserve bool, fc *freshChunk, arrived func()) error {
	return s.putReplicatedS(sha, data, inReserve, fc, arrived, nil)
}

// putReplicatedS: putReplicatedA whose peer copy may already be streaming
// (ps, nil: none; pair.go).
func (s *ChunkStore) putReplicatedS(sha string, data []byte, inReserve bool, fc *freshChunk, arrived func(), ps *peerStream) error {
	_, err := s.putReplicatedM(sha, data, inReserve, fc, arrived, ps)
	return err
}

// putReplicatedM: putReplicatedS; solo: acked by the upload here alone, its
// peer down (peerdown.go).
func (s *ChunkStore) putReplicatedM(sha string, data []byte, inReserve bool, fc *freshChunk, arrived func(), ps *peerStream) (solo bool, err error) {
	if s.overlapsUpload(sha, inReserve, fc) {
		return false, s.putOverlapped(sha, data, inReserve, arrived)
	}
	// a deferred copy is asked about once this PUT is answered: the
	// peer's copy may still be arriving there until then
	deferUp := s.pairDefers(true)
	if err := s.putLocalP(sha, data, false, inReserve, fc, deferUp, pairHold.get()); err != nil {
		return false, err
	}
	if deferUp {
		defer s.armPairWait(sha)
	}
	solo = s.alone()
	if s.peer != "" && !solo {
		if err := s.peerCopy(sha, data, ps); err != nil {
			if !s.canWriteAlone(err) {
				return false, err
			}
			// the peer is down: this PUT, and the next ones, are
			// answered by the upload here (peerdown.go)
			s.peerLost(err)
			solo = true
		}
	}
	if solo || s.s3 != nil && s.durability == "s3" {
		// a chunk left to the peer to upload is uploaded here (enqueue)
		if err := s.waitStoredQ(sha, time.Now().Add(60*time.Second), arrived); err != nil {
			return false, fmt.Errorf("s3 put: %w", err)
		}
		if solo {
			s.link.soloPuts.Add(1)
		}
	}
	return solo, nil
}

// With -durability s3 (and no peer) the local copy is a cache, not where
// the PUT's ack comes from: the ack waits for the S3 upload, which packs
// the bytes the PUT kept in memory (fresh.go), not the local file. So a
// chunk new to this store is stored locally and uploaded at once, and the
// PUT answers once both are done: the same two conditions as storing then
// uploading, without the local write and its fsyncs in front of the upload.
//
// Crash between the two: an upload without the local copy leaves S3 an
// object nothing names yet (no ack went out; the sweep drops it, or the
// client's retry claims it); a local copy without the upload is a 0644 file,
// queued again at start, as today. A failed local store fails the PUT even
// if the upload landed (the reply is the same as before).

// overlapsUpload: the PUT of sha may store locally and upload at once. It
// keeps fc for the upload (fresh.go): without it the upload would read the
// local copy, which may not be there yet.
func (s *ChunkStore) overlapsUpload(sha string, inReserve bool, fc *freshChunk) bool {
	if s.s3 == nil || s.durability != "s3" || s.peer != "" || fc == nil || noOverlap.Load() || !validSha(sha) {
		return false
	}
	if _, err := os.Stat(s.path(sha)); err == nil {
		return false // stored here already: the claim path (putLocalF)
	}
	if !inReserve && s.diskLow() {
		return false // refused before anything is sent, as before
	}
	return s.keepFresh(sha, fc)
}

// noOverlap: tests only (the store-then-upload order of a durable PUT).
var noOverlap atomic.Bool

// putOverlapped stores sha locally while its upload runs (overlapsUpload),
// and returns once both are done.
func (s *ChunkStore) putOverlapped(sha string, data []byte, inReserve bool, arrived func()) error {
	local := make(chan error, 1)
	go func() { local <- s.putLocalF(sha, data, false, inReserve, nil) }()
	up := s.waitStoredQ(sha, time.Now().Add(60*time.Second), arrived)
	if err := <-local; err != nil {
		return err
	}
	if up != nil {
		return fmt.Errorf("s3 put: %w", up)
	}
	s.overlapped.Add(1)
	// the upload may have finished before the local copy was there to be
	// marked (confirm found no file and no entry): mark it now
	s.confirm(sha)
	return nil
}

// getAny reads locally, falling back to the peer, then S3 (filling local).
func (s *ChunkStore) getAny(sha string) ([]byte, error) {
	b, err := s.Get(sha)
	if err == nil || !errors.Is(err, ErrNotFound) {
		return b, err
	}
	if s.peer != "" && !s.alone() {
		if b, err := s.peerGet(sha); err == nil {
			s.peerGets.Add(1)
			// the peer has it: its upload, or its copy in S3, is this
			// one's too (pair.go)
			s.putLocalD(sha, b, false, false, nil, s.s3 != nil && !noPairDefer.Load())
			return b, nil
		}
	}
	if s.s3 != nil {
		return s.fetchOnce(sha)
	}
	return nil, ErrNotFound
}

// setAuth adds this metad's credential to a request to its peer.
func (s *ChunkStore) setAuth(req *http.Request) {
	if s.auth != nil {
		if tok := s.auth(); tok != "" {
			req.Header.Set(wire2.AccessHeader, tok)
		}
	}
}

// peerURL is sha's chunk URL on the peer, in this store's org (the peer's
// store for the same org, not its base store).
func (s *ChunkStore) peerURL(sha, flag string) string { return s.peerAt("/chunk/"+sha, flag) }

// peerGet reads sha from the peer's store for this org. An org store also
// looks in the peer's base store: replicas of org chunks went there before
// replication carried the org.
func (s *ChunkStore) peerGet(sha string) ([]byte, error) {
	b, err := s.peerGetURL(sha, s.peerURL(sha, "local"))
	if errors.Is(err, ErrNotFound) && s.org != "" {
		b, err = s.peerGetURL(sha, s.peer+"/chunk/"+sha+"?local=1")
	}
	return b, err
}

func (s *ChunkStore) peerGetURL(sha, u string) ([]byte, error) {
	req, err := http.NewRequest(http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	s.setAuth(req)
	resp, err := s.client.Do(req)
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
	used, n, waits := s.used, int64(len(s.ents)), int64(len(s.pairWaits))
	s.mu.Unlock()
	solo, soloMs := s.link.soloStats()
	var switches, backs, soloPuts int64
	if s.link != nil {
		switches, backs, soloPuts = s.link.switches.Load(), s.link.backs.Load(), s.link.soloPuts.Load()
	}
	low := int64(0)
	if s.diskLow() { // also refreshes disk free / total
		low = 1
	}
	return map[string]int64{"disk_free": int64(s.disk.free.Load()), "disk_total": int64(s.disk.total.Load()), "disk_low": low,
		"puts": s.puts.Load(), "peer_puts": s.peerPuts.Load(), "peer_fails": s.peerFails.Load(),
		"peer_gets": s.peerGets.Load(), "local_gets": s.gets.Load(), "local_bytes": used, "local_chunks": n,
		"cache_max": s.cacheMax, "s3_pending": s.pending.Load(), "s3_stuck": s.stuck.Load(), "s3_puts": s.s3Puts.Load(), "s3_put_bytes": s.s3PutBytes.Load(),
		"s3_retries": s.s3Retries.Load(), "s3_hedges": s3Hedges.Load(), "s3_errors": s.s3Errs.Load(), "s3_gets": s.s3Gets.Load(),
		"s3_get_bytes": s.s3GetBytes.Load(), "evictions": s.evicts.Load(),
		"f2_pack_puts": s.packPuts.Load(), "f2_recipe_puts": s.recipePuts.Load(), "f2_rewrites": s.rewrites.Load(),
		"f2_recipe_reads": s.recipeGets.Load(), "f2_pack_gets": s.packGets.Load(), "f2_loose_gets": s.looseGets.Load(),
		"f2_dedupe_chunks": s.dedupeChunks.Load(), "f2_new_piece_bytes": s.newPieceBytes.Load(), "f2_claims": s.claims.Load(), "f2_refreshes": s.refreshes.Load(), "f2_legacy_reads": s.legacyReads.Load(), "f2_adopted_chunks": s.adopted.Load(),
		"f2_restored": s.restored.Load(), "f2_unconfirmed": s.unconfirmed.Load(),
		"f2_whole_pack_gets": s.ra.wholeGets.Load(), "f2_extra_frames": s.ra.extraFrames.Load(), "f2_file_ahead_chunks": s.fa.fetched.Load(),
		"f2_range_gets": s.ra.rangeGets.Load(), "f2_read_packs": s.ra.readPacks.Load(), "f2_fill_waits": s.fillWaits.Load(),
		"delta_puts": s.deltas.Load(), "overlapped_puts": s.overlapped.Load(), "cut_reuse": s.cutReuse.Load(), "batch_need_waits": s.needWaits.Load(), "batch_need_slow": s.needSlow.Load(), "delta_base_hits": s.deltaHits.Load(), "delta_refused": s.deltaRefused.Load(),
		"pair_deferred": waits, "pair_streamed": s.pairStreamed.Load(), "pair_stream_fails": s.pairStreamFails.Load(), "pair_peer_confirmed": s.pairConfirmed.Load(),
		"pair_taken_over": s.pairTaken.Load(), "pair_claimed": s.pairClaimed.Load(), "pair_check_errors": s.pairErrs.Load(),
		"pair_solo": solo, "pair_solo_ms": soloMs, "pair_solo_switches": switches, "pair_solo_backs": backs, "pair_solo_puts": soloPuts}
}
