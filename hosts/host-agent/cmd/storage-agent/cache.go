package main

import (
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The storage node holds NO authoritative state. Everything under the cache
// root is a second copy of bytes that are already durable in Scaleway S3, and
// deleting all of it costs nothing but a refill. Every rule in this file
// follows from that: when in doubt, drop the local copy and go upstream.
//
// The hard problem is validity, not capacity. A JuiceFS metadata restore
// (`juicefs load`) REGRESSES the slice counter, so the same object key can
// legitimately hold different bytes afterwards. A cache keyed by object key
// alone would then serve the pre-restore body for a post-restore key and
// corrupt the filesystem silently. Two mechanisms make that impossible:
//
//  1. Entries are keyed by (generation, key, ETag), and a body is only ever
//     returned for an ETag this node confirmed upstream in the generation that
//     is currently in effect.
//  2. The control plane issues a monotonic cache generation on every
//     heartbeat. Any change to it retires the whole index at once. While the
//     generation is unknown — before the first heartbeat, or after the control
//     plane goes stale — the node caches nothing and serves nothing from
//     cache; it is a transparent proxy.

type cacheEntry struct {
	hash        string
	Key         string      `json:"key"`
	ETag        string      `json:"etag"`
	Size        int64       `json:"size"`
	Generation  int64       `json:"generation"`
	ConfirmedAt int64       `json:"confirmed_at"`
	Header      http.Header `json:"header"`
	// SHA-256 of the body as it was admitted, hex. The entry hash is an
	// IDENTITY — sha256(generation || key || ETag) — and says nothing about
	// the bytes on disk, so without this field a same-length corruption of a
	// cached body is indistinguishable from the body itself and is served with
	// a 200. See OpenVerified.
	Digest string `json:"digest"`

	element *list.Element
}

// replayHeaders is the allowlist of upstream response headers kept with a
// cached body. Anything not listed is regenerated from the body on the way out,
// so a stale hop-by-hop or transfer-coding header can never be replayed.
func replayHeaders(src http.Header) http.Header {
	out := http.Header{}
	for name, values := range src {
		lower := strings.ToLower(name)
		keep := lower == "content-type" || lower == "content-encoding" || lower == "cache-control" ||
			lower == "last-modified" || lower == "etag" || lower == "expires" ||
			strings.HasPrefix(lower, "x-amz-meta-") || lower == "x-amz-storage-class" ||
			lower == "x-amz-server-side-encryption" || lower == "x-amz-version-id"
		if keep {
			out[http.CanonicalHeaderKey(name)] = append([]string(nil), values...)
		}
	}
	return out
}

type cacheStats struct {
	CapacityBytes     int64
	UsedBytes         int64
	Entries           int
	Evictions         uint64
	Generation        int64
	FreeBytes         int64
	TotalBytes        int64
	FreeInodes        int64
	TotalInodes       int64
	MinFreeBytes      int64
	AdmissionOff      string
	DiskHealthy       bool
	LastDiskError     string
	FloorBreaches     uint64
	PurgedEntries     uint64
	GenerationBump    uint64
	IntegrityFailures uint64
}

type store struct {
	mu       sync.Mutex
	root     string
	capacity int64
	minFree  int64
	maxObj   int64
	high     float64
	low      float64

	generation int64
	entries    map[string]*cacheEntry
	byKey      map[string]*cacheEntry
	order      *list.List
	used       int64

	// admissionOff is non-empty when this node must stop WRITING to the cache.
	// It never stops the node answering: a degraded storage node degrades to a
	// transparent pass-through proxy, because a read accelerator that can
	// refuse a read is worse than no read accelerator at all.
	admissionOff  string
	lastDiskError string
	diskHealthy   bool

	evictions         uint64
	floorBreaches     uint64
	purged            uint64
	generationBump    uint64
	integrityFailures uint64

	freeBytes, totalBytes  int64
	freeInodes, totalNodes int64

	now      func() time.Time
	statfs   func(string) (fsStats, error)
	purgeDir func(string)
}

func newStore(c *config) (*store, error) {
	s := &store{
		root: c.root, capacity: c.capacityBytes, minFree: c.minFreeBytes, maxObj: c.maxObjectBytes,
		high: c.highWatermark, low: c.lowWatermark,
		entries: map[string]*cacheEntry{}, byKey: map[string]*cacheEntry{}, order: list.New(),
		now: time.Now, statfs: filesystemStats, diskHealthy: true,
	}
	s.purgeDir = func(dir string) { go func() { _ = os.RemoveAll(dir) }() }
	if err := os.MkdirAll(s.root, 0o700); err != nil {
		return nil, fmt.Errorf("create cache root: %w", err)
	}
	s.refreshFilesystem()
	return s, nil
}

func (s *store) generationDir(generation int64) string {
	return filepath.Join(s.root, "g"+strconv.FormatInt(generation, 10))
}

func entryHash(generation int64, key, etag string) string {
	sum := sha256.Sum256([]byte(strconv.FormatInt(generation, 10) + "\x00" + key + "\x00" + normalizeETag(etag)))
	return hex.EncodeToString(sum[:])
}

// normalizeETag strips the quoting S3 applies so a weak comparison never
// depends on transport formatting. A weak validator (W/"...") is rejected
// outright by the caller: a body may only be cached against a strong one.
func normalizeETag(etag string) string {
	return strings.Trim(strings.TrimSpace(etag), `"`)
}

func strongETag(etag string) bool {
	etag = strings.TrimSpace(etag)
	if etag == "" || strings.HasPrefix(etag, "W/") || strings.HasPrefix(etag, "w/") {
		return false
	}
	return len(normalizeETag(etag)) > 0
}

func (s *store) bodyPath(generation int64, hash string) string {
	return filepath.Join(s.generationDir(generation), hash[:2], hash+".bin")
}

func (s *store) metaPath(generation int64, hash string) string {
	return filepath.Join(s.generationDir(generation), hash[:2], hash+".json")
}

// Generation returns the generation in effect. 0 means unknown: the control
// plane has not told this node which generation it is serving, so the cache is
// bypassed entirely and every request is proxied.
func (s *store) Generation() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.generation
}

// SetGeneration adopts a control-plane generation. Any CHANGE retires the whole
// index synchronously, before this call returns, so no request can observe a
// window in which an old-generation body is still reachable. The old directory
// is unlinked in the background; nothing in it is authoritative, so its removal
// is never on a request path.
//
// A generation that moves BACKWARDS is adopted too, and logged. A restore is
// precisely the event that regresses a counter, and refusing to follow it back
// would leave this node serving bodies from a future that no longer exists.
func (s *store) SetGeneration(generation int64) (changed bool, previous int64) {
	s.mu.Lock()
	previous = s.generation
	if generation == previous {
		s.mu.Unlock()
		return false, previous
	}
	stale := previous
	s.generation = generation
	s.entries = map[string]*cacheEntry{}
	s.byKey = map[string]*cacheEntry{}
	s.order = list.New()
	s.used = 0
	s.generationBump++
	s.mu.Unlock()

	if stale > 0 {
		// RENAMED before it is purged, and renamed synchronously.
		//
		// The purge is asynchronous — nothing in a retired generation is
		// authoritative, so its removal must never sit on a request path — and
		// that left a window in which the directory still existed under its
		// own name. A generation that rolls back N -> M -> N inside that
		// window found gN still on disk and RE-INDEXED it, serving bodies from
		// a generation that had been explicitly retired, as fresh hits, with
		// no revalidation. The whole point of the counter is that a retirement
		// is final.
		//
		// The rename is atomic and costs one syscall; after it, loadGeneration
		// cannot find the directory under any generation number, and
		// purgeOtherGenerations still sweeps the renamed copy because it too
		// begins with "g".
		dir := s.generationDir(stale)
		retired := fmt.Sprintf("%s.retired-%d", dir, s.now().UnixNano())
		if err := os.Rename(dir, retired); err == nil {
			s.purgeDir(retired)
		} else {
			s.purgeDir(dir)
		}
	}
	if generation > 0 {
		if err := os.MkdirAll(filepath.Join(s.generationDir(generation), "tmp"), 0o700); err != nil {
			s.noteDiskError(err)
		}
		s.loadGeneration(generation)
		s.purgeOtherGenerations(generation)
	}
	return true, previous
}

// loadGeneration re-indexes bodies this node wrote before a restart. Same
// generation means the control plane still vouches for the same bytes, so the
// entries are re-usable; anything unreadable, mismatched, or half-written is
// deleted rather than repaired, because the durable copy is upstream.
func (s *store) loadGeneration(generation int64) {
	dir := s.generationDir(generation)
	found := make([]*cacheEntry, 0, 64)
	err := filepath.WalkDir(dir, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.IsDir() {
			if d.Name() == "tmp" && path != dir {
				_ = os.RemoveAll(path)
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".json") {
			return nil
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			_ = os.Remove(path)
			return nil
		}
		var entry cacheEntry
		// A missing digest is an entry written by an agent that could not
		// prove its own bytes. It is dropped rather than trusted: the
		// authoritative copy is upstream and a refill costs one round trip.
		if err := json.Unmarshal(raw, &entry); err != nil || entry.Generation != generation || entry.Key == "" || !strongETag(entry.ETag) || !validDigest(entry.Digest) {
			_ = os.Remove(path)
			_ = os.Remove(strings.TrimSuffix(path, ".json") + ".bin")
			return nil
		}
		entry.hash = strings.TrimSuffix(filepath.Base(path), ".json")
		if entry.hash != entryHash(generation, entry.Key, entry.ETag) {
			_ = os.Remove(path)
			_ = os.Remove(strings.TrimSuffix(path, ".json") + ".bin")
			return nil
		}
		info, err := os.Stat(strings.TrimSuffix(path, ".json") + ".bin")
		if err != nil || info.Size() != entry.Size {
			_ = os.Remove(path)
			_ = os.Remove(strings.TrimSuffix(path, ".json") + ".bin")
			return nil
		}
		found = append(found, &entry)
		return nil
	})
	if err != nil {
		s.noteDiskError(err)
	}
	sort.Slice(found, func(i, j int) bool { return found[i].ConfirmedAt < found[j].ConfirmedAt })
	s.mu.Lock()
	for _, entry := range found {
		if s.generation != generation {
			break
		}
		if existing, ok := s.byKey[entry.Key]; ok {
			s.removeLocked(existing)
		}
		entry.element = s.order.PushBack(entry)
		s.entries[entry.hash] = entry
		s.byKey[entry.Key] = entry
		s.used += entry.Size
	}
	s.mu.Unlock()
	s.evictToLowWatermark()
}

func (s *store) purgeOtherGenerations(keep int64) {
	names, err := os.ReadDir(s.root)
	if err != nil {
		return
	}
	for _, name := range names {
		if !name.IsDir() || !strings.HasPrefix(name.Name(), "g") {
			continue
		}
		if name.Name() == "g"+strconv.FormatInt(keep, 10) {
			continue
		}
		s.purgeDir(filepath.Join(s.root, name.Name()))
	}
}

// Lookup returns the entry currently held for a key in the generation in
// effect. A caller must still confirm the ETag before a body is served: the
// entry carries the ETag it was confirmed at, and Fresh says whether that
// confirmation is still inside the revalidation window.
func (s *store) Lookup(key string, generation int64) (*cacheEntry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if generation <= 0 || generation != s.generation {
		return nil, false
	}
	entry, ok := s.byKey[key]
	if !ok || entry.Generation != generation {
		return nil, false
	}
	s.order.MoveToBack(entry.element)
	copied := *entry
	return &copied, true
}

func (s *store) Fresh(entry *cacheEntry, ttlSeconds int64) bool {
	return s.now().Unix()-entry.ConfirmedAt < ttlSeconds
}

// Confirm records that a conditional upstream request returned 304 for this
// entry: the bytes on disk are still the bytes upstream holds, so the
// revalidation clock restarts without moving a byte.
func (s *store) Confirm(hash string, generation int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.entries[hash]
	if !ok || s.generation != generation || entry.Generation != generation {
		return
	}
	entry.ConfirmedAt = s.now().Unix()
	// The meta file is refreshed opportunistically. Losing the refresh costs a
	// revalidation after a restart, never correctness.
	if raw, err := json.Marshal(entry); err == nil {
		_ = os.WriteFile(s.metaPath(generation, hash), raw, 0o600)
	}
}

// OpenVerified returns a reader for a cached body whose CONTENT has just been
// proved to be the content that was admitted. Any failure — a truncated file, a
// deleted file, an I/O error, a digest mismatch — drops the entry and reports
// miss, so the caller falls through to upstream. There is no error path that
// reaches a client, and no path on which unverified bytes do.
//
// Why the length check was not enough: the entry hash is an identity derived
// from (generation, key, ETag) and the size field is a length. Neither is a
// function of the stored bytes, so any corruption that preserves the length —
// a flipped bit, a partial overwrite, a bit-rot event, a same-size file swapped
// in by anything that can write the cache directory — passed both checks and
// was served with a 200 and a correct-looking ETag. That is the one failure
// mode a read accelerator must never have: it turns a cache into a source of
// wrong answers that look authoritative.
//
// WHAT THIS COSTS, AND WHY IT IS STILL THE DEFAULT. Verification is a full
// SHA-256 pass over the body before the first byte is written to the client, so
// a hit reads the file twice. The second pass is served from page cache, and
// SHA-256 runs at multiple GB/s on any CPU this fleet uses, so the added
// latency is roughly size/3GB/s: ~1.3 ms for a 4 MiB JuiceFS block and ~21 ms
// at the 64 MiB per-object ceiling. That is charged against a cache hit whose
// alternative is a wide-area round trip to Scaleway, so it is not close.
//
// The faster alternatives were considered and rejected as DEFAULTS, not
// forever: verifying on admission only (leaves rest-corruption undetected,
// which is the case actually reported), verifying lazily while streaming
// (detects the corruption after the client already has it, which is the thing
// being fixed), and a background scrub (bounded staleness on a correctness
// property). If a profile ever shows this pass is the bottleneck, the right
// answer is a scrub PLUS admission verification and an explicit, documented
// weakening — not silently dropping the check here.
func (s *store) OpenVerified(entry *cacheEntry) (*os.File, bool) {
	f, err := os.Open(s.bodyPath(entry.Generation, entry.hash))
	if err != nil {
		s.noteDiskError(err)
		s.Drop(entry.hash)
		return nil, false
	}
	info, err := f.Stat()
	if err != nil || info.Size() != entry.Size {
		_ = f.Close()
		s.Drop(entry.hash)
		return nil, false
	}
	if !validDigest(entry.Digest) {
		_ = f.Close()
		s.Drop(entry.hash)
		return nil, false
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		_ = f.Close()
		s.noteDiskError(err)
		s.Drop(entry.hash)
		return nil, false
	}
	if hex.EncodeToString(hasher.Sum(nil)) != entry.Digest {
		_ = f.Close()
		s.mu.Lock()
		s.integrityFailures++
		s.mu.Unlock()
		// A corrupt body is a disk fact, not a request fact: it is recorded so
		// the heartbeat carries it and an operator sees a node rotting rather
		// than a cache that has merely gone cold.
		s.noteDiskError(fmt.Errorf("cached body %s failed its content digest and was discarded", entry.hash))
		s.Drop(entry.hash)
		return nil, false
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		_ = f.Close()
		s.Drop(entry.hash)
		return nil, false
	}
	return f, true
}

func validDigest(d string) bool {
	if len(d) != 64 {
		return false
	}
	_, err := hex.DecodeString(d)
	return err == nil
}

// DropKey removes whatever this node holds for an object key, whatever ETag or
// generation it was admitted under. It is what a successful mutating verb calls:
// see proxy.passThrough.
func (s *store) DropKey(key string) {
	s.mu.Lock()
	entry, ok := s.byKey[key]
	if !ok {
		s.mu.Unlock()
		return
	}
	hash, generation := entry.hash, entry.Generation
	s.removeLocked(entry)
	s.mu.Unlock()
	_ = os.Remove(s.bodyPath(generation, hash))
	_ = os.Remove(s.metaPath(generation, hash))
}

func (s *store) Drop(hash string) {
	s.mu.Lock()
	entry, ok := s.entries[hash]
	if ok {
		s.removeLocked(entry)
	}
	generation := s.generation
	s.mu.Unlock()
	if ok {
		_ = os.Remove(s.bodyPath(generation, hash))
		_ = os.Remove(s.metaPath(generation, hash))
	}
}

func (s *store) removeLocked(entry *cacheEntry) {
	if entry.element != nil {
		s.order.Remove(entry.element)
		entry.element = nil
	}
	delete(s.entries, entry.hash)
	if current, ok := s.byKey[entry.Key]; ok && current == entry {
		delete(s.byKey, entry.Key)
	}
	s.used -= entry.Size
	if s.used < 0 {
		s.used = 0
	}
}

// AdmissionRefusal names why this response must not be written to disk, or ""
// when it may be. It is consulted BEFORE any byte is spooled, so a refused
// admission costs nothing but the bytes already flowing to the client.
func (s *store) AdmissionRefusal(generation, size int64, etag string) string {
	if generation <= 0 {
		return "cache generation is unknown"
	}
	if !strongETag(etag) {
		return "response carries no strong ETag"
	}
	if size < 0 {
		return "response length is unknown"
	}
	if size > s.maxObj {
		return "response is larger than the per-object ceiling"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if generation != s.generation {
		return "cache generation changed while the response was in flight"
	}
	if s.admissionOff != "" {
		return s.admissionOff
	}
	if s.used+size > s.capacity {
		// Not a refusal on its own: eviction runs after each admission and will
		// make room. Refuse only when a single object cannot fit the budget.
		if size > int64(float64(s.capacity)*s.low) {
			return "response does not fit the cache budget"
		}
	}
	return ""
}

// Spooler stages a body beside the client's copy. Nothing it does is on the
// acknowledgement path of any request: it is fed from a tee of the bytes
// already being streamed to the caller, and every one of its failures is
// swallowed into "no cache entry", never into a client-visible error.
type Spooler struct {
	store      *store
	file       *os.File
	path       string
	generation int64
	written    int64
	broken     bool
	// Computed from the same bytes the client is receiving, on the way past.
	// Hashing here rather than re-reading the finished file means the digest is
	// a fact about what was SERVED, not about what a later read finds on disk —
	// which is exactly the difference OpenVerified checks.
	digest hash.Hash
}

func (s *store) Spool(generation int64) *Spooler {
	dir := filepath.Join(s.generationDir(generation), "tmp")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		s.noteDiskError(err)
		return &Spooler{store: s, broken: true}
	}
	f, err := os.CreateTemp(dir, "body-*")
	if err != nil {
		s.noteDiskError(err)
		return &Spooler{store: s, broken: true}
	}
	return &Spooler{store: s, file: f, path: f.Name(), generation: generation, digest: sha256.New()}
}

func (sp *Spooler) Write(p []byte) (int, error) {
	if sp.broken || sp.file == nil {
		return len(p), nil
	}
	n, err := sp.file.Write(p)
	if err == nil && sp.digest != nil {
		_, _ = sp.digest.Write(p[:n])
	}
	if err != nil {
		sp.store.noteDiskError(err)
		sp.Abort()
		// The tee never fails the copy it rides on. Reporting the full length
		// keeps io.MultiWriter streaming to the client after the disk has gone.
		return len(p), nil
	}
	sp.written += int64(n)
	return len(p), nil
}

func (sp *Spooler) Abort() {
	if sp.file != nil {
		_ = sp.file.Close()
		_ = os.Remove(sp.path)
		sp.file = nil
	}
	sp.broken = true
}

// Commit publishes a spooled body as a cache entry. It is called only after the
// client has received the whole response, so a commit can never be mistaken for
// an acknowledgement of anything.
func (sp *Spooler) Commit(key, etag string, size int64, header http.Header) bool {
	if sp.broken || sp.file == nil {
		sp.Abort()
		return false
	}
	s := sp.store
	if sp.written != size {
		sp.Abort()
		return false
	}
	if err := sp.file.Sync(); err != nil {
		s.noteDiskError(err)
		sp.Abort()
		return false
	}
	if err := sp.file.Close(); err != nil {
		s.noteDiskError(err)
		sp.file = nil
		_ = os.Remove(sp.path)
		return false
	}
	sp.file = nil

	hash := entryHash(sp.generation, key, etag)
	digest := ""
	if sp.digest != nil {
		digest = hex.EncodeToString(sp.digest.Sum(nil))
	}
	if !validDigest(digest) {
		// Unreachable with a live hasher, and a deliberate hard stop if that
		// ever changes: an entry with no digest is an entry OpenVerified will
		// refuse, so writing one would silently turn the cache off.
		_ = os.Remove(sp.path)
		return false
	}
	entry := &cacheEntry{
		hash: hash, Key: key, ETag: normalizeETag(etag), Size: size,
		Generation: sp.generation, ConfirmedAt: s.now().Unix(), Header: replayHeaders(header),
		Digest: digest,
	}
	bodyPath := s.bodyPath(sp.generation, hash)
	if err := os.MkdirAll(filepath.Dir(bodyPath), 0o700); err != nil {
		s.noteDiskError(err)
		_ = os.Remove(sp.path)
		return false
	}
	if err := os.Chmod(sp.path, 0o600); err != nil {
		s.noteDiskError(err)
		_ = os.Remove(sp.path)
		return false
	}
	if err := os.Rename(sp.path, bodyPath); err != nil {
		s.noteDiskError(err)
		_ = os.Remove(sp.path)
		return false
	}
	raw, err := json.Marshal(entry)
	if err == nil {
		err = os.WriteFile(s.metaPath(sp.generation, hash), raw, 0o600)
	}
	if err != nil {
		s.noteDiskError(err)
		_ = os.Remove(bodyPath)
		return false
	}

	s.mu.Lock()
	if s.generation != sp.generation {
		// The generation turned over while this body was in flight. It is not
		// valid for the generation now in effect, so it is deleted rather than
		// indexed — this is the window the ETag key alone would not close.
		s.mu.Unlock()
		_ = os.Remove(bodyPath)
		_ = os.Remove(s.metaPath(sp.generation, hash))
		return false
	}
	if existing, ok := s.byKey[key]; ok && existing.hash != hash {
		stale := existing.hash
		staleGeneration := existing.Generation
		s.removeLocked(existing)
		defer func() {
			_ = os.Remove(s.bodyPath(staleGeneration, stale))
			_ = os.Remove(s.metaPath(staleGeneration, stale))
		}()
	}
	if existing, ok := s.entries[hash]; ok {
		s.removeLocked(existing)
	}
	entry.element = s.order.PushBack(entry)
	s.entries[hash] = entry
	s.byKey[key] = entry
	s.used += size
	s.mu.Unlock()
	s.evictToLowWatermark()
	return true
}

// evictToLowWatermark trims the cache to the low watermark once the high one is
// crossed, oldest use first. Eviction deletes disposable copies only, so it
// never has to coordinate with anything.
func (s *store) evictToLowWatermark() {
	high := int64(float64(s.capacity) * s.high)
	low := int64(float64(s.capacity) * s.low)
	s.mu.Lock()
	if s.used <= high {
		s.mu.Unlock()
		return
	}
	type doomed struct {
		generation int64
		hash       string
	}
	var removals []doomed
	for s.used > low {
		front := s.order.Front()
		if front == nil {
			break
		}
		entry := front.Value.(*cacheEntry)
		removals = append(removals, doomed{entry.Generation, entry.hash})
		s.removeLocked(entry)
		s.evictions++
	}
	s.mu.Unlock()
	for _, item := range removals {
		_ = os.Remove(s.bodyPath(item.generation, item.hash))
		_ = os.Remove(s.metaPath(item.generation, item.hash))
	}
}

// refreshFilesystem re-measures the disk and arms or disarms the storage guard.
// Crossing the free-space floor turns CACHING off, never SERVING: a node with a
// full disk still proxies every request, and the entries it already holds are
// still valid bytes it can answer from.
func (s *store) refreshFilesystem() {
	stats, err := s.statfs(s.root)
	s.mu.Lock()
	if err != nil {
		s.mu.Unlock()
		s.noteDiskError(err)
		return
	}
	s.freeBytes, s.totalBytes = stats.FreeBytes, stats.TotalBytes
	s.freeInodes, s.totalNodes = stats.FreeInodes, stats.TotalInodes
	breached := stats.FreeBytes < s.minFree
	if breached && s.admissionOff == "" {
		s.admissionOff = "free space is below the configured floor"
		s.floorBreaches++
	} else if !breached && s.admissionOff == "free space is below the configured floor" {
		s.admissionOff = ""
	}
	s.mu.Unlock()
	if breached {
		s.evictToLowWatermark()
	}
}

// DisableAdmission latches caching off for a reason the filesystem cannot see —
// a failed boot-drift check, a drain directive, an unrecoverable disk error.
// Passing "" clears it. Serving is untouched in every case.
func (s *store) DisableAdmission(reason string) {
	s.mu.Lock()
	s.admissionOff = reason
	s.mu.Unlock()
}

func (s *store) AdmissionDisabledReason() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.admissionOff
}

func (s *store) noteDiskError(err error) {
	if err == nil || errors.Is(err, io.EOF) {
		return
	}
	message := err.Error()
	if runes := []rune(message); len(runes) > 500 {
		message = string(runes[:500])
	}
	s.mu.Lock()
	s.lastDiskError = message
	s.diskHealthy = false
	s.mu.Unlock()
}

// Purge drops every entry and every byte. Used when the node must stop
// answering from cache but must keep proxying.
func (s *store) Purge() {
	s.mu.Lock()
	generation := s.generation
	s.entries = map[string]*cacheEntry{}
	s.byKey = map[string]*cacheEntry{}
	s.order = list.New()
	s.used = 0
	s.purged++
	s.mu.Unlock()
	if generation > 0 {
		s.purgeDir(s.generationDir(generation))
	}
}

func (s *store) Stats() cacheStats {
	s.mu.Lock()
	defer s.mu.Unlock()
	return cacheStats{
		CapacityBytes: s.capacity, UsedBytes: s.used, Entries: len(s.entries),
		Evictions: s.evictions, Generation: s.generation,
		FreeBytes: s.freeBytes, TotalBytes: s.totalBytes,
		FreeInodes: s.freeInodes, TotalInodes: s.totalNodes,
		MinFreeBytes: s.minFree, AdmissionOff: s.admissionOff,
		DiskHealthy: s.diskHealthy, LastDiskError: s.lastDiskError,
		FloorBreaches: s.floorBreaches, PurgedEntries: s.purged,
		GenerationBump: s.generationBump, IntegrityFailures: s.integrityFailures,
	}
}

// AdoptCapacity applies a control-plane budget push, clamped by the size of the
// filesystem the cache actually lives on. Capacity is a budget, not a security
// control: an unusable number is refused and logged, and the node keeps running
// at the capacity it had. Unlike the regional cache there is no persisted
// floor, because nothing here is expensive to refill — a storage node that
// comes back smaller costs a warm-up, not a restore.
func (s *store) AdoptCapacity(pushed int64) {
	if pushed <= 0 {
		return
	}
	s.mu.Lock()
	current, total := s.capacity, s.totalBytes
	s.mu.Unlock()
	if pushed == current {
		return
	}
	if total > 0 && pushed > total {
		log.Printf("storage-agent refusing control-plane capacity_bytes=%d: %s holds only %d bytes", pushed, s.root, total)
		return
	}
	s.mu.Lock()
	s.capacity = pushed
	s.mu.Unlock()
	log.Printf("storage-agent adopted capacity_bytes=%d from control plane (was %d)", pushed, current)
	s.evictToLowWatermark()
}
