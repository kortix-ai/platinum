//go:build linux

package vold

import (
	"bufio"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

// The chunk journal: what the tries to commit a format 2 epoch stored,
// beside the epoch's overlay (epoch-<id>.chunks), so a retry stores only
// what no earlier try did: in this process (in place of an in-memory map
// that stopped at a million chunks) and after a restart of it.
//
// It is only ever a hint. A record goes in once its pack's PUT returned, a
// try reuses a chunk only through the writer's checks (the full sha, its
// length, a valid ref) and a claim of its pack, and the store a new process
// starts with has claimed nothing: its first claim of a replayed pack asks
// S3 (a HEAD, the refresh of an old pack, a restore from trash), which keeps
// volimg.PackTrustedFor + commitCap inside gcTrashFloor. A torn, foreign or
// unreadable journal costs uploads, never data: replay stops at the first
// bad record, a header that names another epoch or commit is dropped, and an
// I/O error turns the journal off for the epoch.
//
// The file: a header (journalMagic, version, the epoch's org, volume, commit
// id and number, its creation time, a CRC32C), then one record per stored
// pack:
//
//	u32 len | u32 crc32c(payload) | payload
//	payload: pack sha (32) | stored at, unix ns (8) | u32 n | n entries
//	entry:   sha (32) | off u64 | stored u32 | frameRaw u32 | at u32 | raw u32
//
// In memory an epoch keeps an open-addressed index of 8-byte sha prefixes to
// the entries' file offsets and the records' packs (journalBytes); the
// entries themselves are read back from the file when a lookup hits.

const (
	journalMagic   = "PTVCHKJ\x00"
	journalVersion = 1
	journalEntry   = 32 + 8 + 4*4
	journalPackHdr = 32 + 8 + 4
	journalRecHdr  = 8
	// journalFlushBytes and journalFlushEvery bound what a crash of the
	// daemon loses of a try's records (the next try stores them again).
	journalFlushBytes = 8 << 20
	journalFlushEvery = 2 * time.Second
	journalHeaderMax  = 4096
	// Header parsing/encoding can own the payload, CRC input and decoded
	// strings together. Reserve scratch for all of them before allocation.
	journalHeaderScratch = 4 * (journalHeaderMax + 20)
	journalPacksMax      = 1 << 16 // entries in one record (a pack holds ~500)
)

// journalMaxBytes bounds one epoch's journal (about 19M chunks, 800 GB of
// new data at the average chunk). Past it the journal takes no more records,
// and a retry stores the rest again. A var for tests.
var journalMaxBytes int64 = 1 << 30

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

func journalPath(dir string, id int) string {
	return filepath.Join(dir, fmt.Sprintf("epoch-%d.chunks", id))
}

// journalHeader binds a journal to one epoch's commit.
type journalHeader struct {
	Org, VolumeID, CommitID string
	Epoch                   int
}

func (h journalHeader) encode(created int64) []byte {
	var f []byte
	for _, s := range []string{h.Org, h.VolumeID, h.CommitID} {
		f = binary.LittleEndian.AppendUint16(f, uint16(len(s)))
		f = append(f, s...)
	}
	f = binary.LittleEndian.AppendUint64(f, uint64(h.Epoch))
	f = binary.LittleEndian.AppendUint64(f, uint64(created))
	b := append([]byte(journalMagic), 0, 0, 0, 0, 0, 0, 0, 0)
	binary.LittleEndian.PutUint32(b[8:], journalVersion)
	binary.LittleEndian.PutUint32(b[12:], uint32(len(f)))
	b = append(b, f...)
	return binary.LittleEndian.AppendUint32(b, crc32.Checksum(b, castagnoli))
}

var errJournalHeader = errors.New("vold: chunk journal header does not match")

// readJournalHeader reads and checks a journal's header: it must be whole,
// of this version and name want. It returns the header's length.
func readJournalHeader(r io.Reader, want journalHeader) (int64, error) {
	var fixed [16]byte
	if _, err := io.ReadFull(r, fixed[:]); err != nil {
		return 0, fmt.Errorf("%w: %v", errJournalHeader, err)
	}
	if string(fixed[:8]) != journalMagic || binary.LittleEndian.Uint32(fixed[8:]) != journalVersion {
		return 0, fmt.Errorf("%w: magic or version", errJournalHeader)
	}
	n := binary.LittleEndian.Uint32(fixed[12:])
	if n > journalHeaderMax {
		return 0, fmt.Errorf("%w: length %d", errJournalHeader, n)
	}
	rest := make([]byte, n+4)
	if _, err := io.ReadFull(r, rest); err != nil {
		return 0, fmt.Errorf("%w: %v", errJournalHeader, err)
	}
	all := append(fixed[:], rest[:n]...)
	if crc32.Checksum(all, castagnoli) != binary.LittleEndian.Uint32(rest[n:]) {
		return 0, fmt.Errorf("%w: crc", errJournalHeader)
	}
	f := rest[:n]
	var got journalHeader
	for _, s := range []*string{&got.Org, &got.VolumeID, &got.CommitID} {
		if len(f) < 2 {
			return 0, fmt.Errorf("%w: short", errJournalHeader)
		}
		l := int(binary.LittleEndian.Uint16(f))
		if len(f) < 2+l {
			return 0, fmt.Errorf("%w: short", errJournalHeader)
		}
		*s, f = string(f[2:2+l]), f[2+l:]
	}
	if len(f) != 16 {
		return 0, fmt.Errorf("%w: short", errJournalHeader)
	}
	got.Epoch = int(binary.LittleEndian.Uint64(f))
	if got != want {
		return 0, fmt.Errorf("%w: names %s/%s commit %s epoch %d", errJournalHeader, got.Org, got.VolumeID, got.CommitID, got.Epoch)
	}
	return int64(16 + n + 4), nil
}

// journalSlot is one index entry: the entry at off (0: empty, as no entry
// is at the start of the file) is a chunk whose sha starts with key.
type journalSlot struct{ key, off uint64 }

// journalRec is one record: its pack, and where its entries start.
type journalRec struct {
	off  int64
	pack Sha
}

// chunkJournal is one epoch's journal. Lookups come from the planner,
// records from the uploads, writes from the flusher: mu guards the index,
// the records and the bytes not yet written; the file's own bytes are read
// without it.
type chunkJournal struct {
	path string
	hdr  journalHeader

	// alloc serializes journal changes while a memory admission waits without
	// mu: the flusher must remain able to release its in-flight buffer.
	alloc sync.Mutex
	mu    sync.Mutex
	f     *os.File // nil until the first flush (or a replay)
	// size is the journal's length, the bytes still in buf included; buf
	// starts at bufOff, and inflight (at inflightOff) is being written.
	size, bufOff int64
	buf          []byte
	inflight     []byte
	inflightOff  int64
	slots        []journalSlot
	n            int
	recs         []journalRec
	// replayed: the index came from a file an earlier mount of the epoch
	// left (a restart); prefetched: its packs went to a write's Prefetch.
	replayed, prefetched bool
	indexed              bool
	full, broken         bool
	// memory belongs to this commit attempt's hold. Every backing allocation
	// is charged before make; held includes in-flight buffers and capacities.
	// No index or buffer is retained after the attempt releases its hold.
	memory func(int64) error
	held   int64

	kick       chan struct{}
	stop, done chan struct{}
}

var errJournalMemory = errors.New("vold: chunk journal memory admission")
var errJournalOff = errors.New("vold: chunk journal disabled by I/O failure")

// reserve is called with mu and alloc held. The pool can wait, so let the
// flusher finish and free memory meanwhile. Other allocators wait on alloc.
func (j *chunkJournal) reserve(n int64) error {
	if n <= 0 {
		return nil
	}
	if memory := j.memory; memory != nil {
		j.mu.Unlock()
		err := memory(n)
		j.mu.Lock()
		if err != nil {
			return fmt.Errorf("%w: %w", errJournalMemory, err)
		}
	}
	j.held += n
	if j.broken {
		j.free(n)
		return errJournalOff
	}
	return nil
}

// free releases only an allocation whose last owner has dropped it.
func (j *chunkJournal) free(n int64) {
	if n <= 0 {
		return
	}
	j.held -= n
	if j.memory != nil {
		_ = j.memory(-n)
	}
}

// unload keeps the on-disk journal for retry but drops all attempt-local
// memory before the outer commit hold is released. The flusher has ended.
// The descriptor is only an identity guard for later removal, not an index.
func (j *chunkJournal) unload() {
	j.alloc.Lock()
	defer j.alloc.Unlock()
	j.mu.Lock()
	held, memory := j.held, j.memory
	j.memory, j.held = nil, 0
	j.buf, j.inflight, j.slots, j.recs = nil, nil, nil, nil
	j.n, j.size, j.bufOff = 0, 0, 0
	j.replayed, j.prefetched, j.full = false, false, false
	j.indexed = false
	j.mu.Unlock()
	if memory != nil && held > 0 {
		_ = memory(-held)
	}
}

func newChunkJournal(dir string, h journalHeader) *chunkJournal {
	return &chunkJournal{path: journalPath(dir, h.Epoch), hdr: h}
}

// load replays the journal an earlier mount of the epoch left, if any:
// every whole record up to the first bad one, the file cut back to it. A
// journal of another epoch or commit is removed.
func (j *chunkJournal) load() error {
	j.alloc.Lock()
	defer j.alloc.Unlock()
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.broken || j.indexed {
		return nil
	}
	f := j.f
	var err error
	if f == nil {
		f, err = os.OpenFile(j.path, os.O_RDWR, 0)
	} else {
		_, err = f.Seek(0, io.SeekStart)
	}
	if err != nil {
		if f != nil {
			f.Close()
			j.f = nil
		}
		if !os.IsNotExist(err) {
			log.Printf("[vold] chunk journal %s: %v; not used", j.path, err)
		}
		return nil
	}
	end, keys, err := j.replay(f)
	if err != nil {
		if errors.Is(err, errJournalMemory) {
			// Refusal is not corruption. No truncate/remove: all complete
			// records remain available to the next admitted attempt. Keep
			// the identity guard so discarding this epoch can remove them.
			j.f = f
			j.reset()
			return err
		}
		f.Close()
		j.f = nil
		log.Printf("[vold] chunk journal %s: %v; removed", j.path, err)
		_ = os.Remove(j.path)
		j.reset()
		return nil
	}
	if st, serr := f.Stat(); serr == nil && st.Size() > end {
		log.Printf("[vold] chunk journal %s: %d bytes past its last whole record; cut", j.path, st.Size()-end)
		if terr := f.Truncate(end); terr != nil {
			f.Close()
			j.f = nil
			log.Printf("[vold] chunk journal %s: %v; removed", j.path, terr)
			_ = os.Remove(j.path)
			j.reset()
			return nil
		}
	}
	j.f, j.size, j.bufOff, j.replayed = f, end, end, true
	j.indexed = true
	log.Printf("[vold] chunk journal %s: %d chunks in %d packs from an earlier try", j.path, keys, len(j.recs))
	return nil
}

func (j *chunkJournal) reset() {
	old := int64(cap(j.slots))*16 + int64(cap(j.recs))*40
	j.slots, j.n, j.recs, j.replayed = nil, 0, nil, false
	j.free(old)
}

// replay indexes f's records and returns where the last whole one ends.
func (j *chunkJournal) replay(f *os.File) (int64, int, error) {
	const readerBytes = 1 << 20
	if err := j.reserve(readerBytes + journalHeaderScratch); err != nil {
		return 0, 0, err
	}
	defer j.free(readerBytes + journalHeaderScratch)
	r := bufio.NewReaderSize(f, 1<<20)
	off, err := readJournalHeader(r, j.hdr)
	if err != nil {
		return 0, 0, err
	}
	var head [journalRecHdr]byte
	var payload []byte
	defer func() { n := cap(payload); payload = nil; j.free(int64(n)) }()
	for {
		if _, err := io.ReadFull(r, head[:]); err != nil {
			return off, j.n, nil // the end, or a torn record
		}
		l := binary.LittleEndian.Uint32(head[:])
		if l < journalPackHdr || (l-journalPackHdr)%journalEntry != 0 || (l-journalPackHdr)/journalEntry > journalPacksMax {
			return off, j.n, nil
		}
		if cap(payload) < int(l) {
			if err := j.reserve(int64(l)); err != nil {
				return off, j.n, err
			}
			old := cap(payload)
			payload = make([]byte, l)
			j.free(int64(old))
		}
		payload = payload[:l]
		if _, err := io.ReadFull(r, payload); err != nil {
			return off, j.n, nil
		}
		if crc32.Checksum(payload, castagnoli) != binary.LittleEndian.Uint32(head[4:]) ||
			binary.LittleEndian.Uint32(payload[40:]) != (l-journalPackHdr)/journalEntry {
			return off, j.n, nil
		}
		if err := j.index(off, payload); err != nil {
			return off, j.n, err
		}
		off += journalRecHdr + int64(l)
	}
}

// index adds a record (whose header is at off) to the index.
func (j *chunkJournal) index(off int64, payload []byte) error {
	var pack Sha
	copy(pack[:], payload)
	first := off + journalRecHdr + journalPackHdr
	if len(j.recs) == cap(j.recs) {
		n := max(16, 2*cap(j.recs))
		if err := j.reserve(int64(n) * 40); err != nil {
			return err
		}
		old := cap(j.recs)
		next := make([]journalRec, len(j.recs), n)
		copy(next, j.recs)
		j.recs = next
		j.free(int64(old) * 40)
	}
	j.recs = append(j.recs, journalRec{off: first, pack: pack})
	for i := journalPackHdr; i+journalEntry <= len(payload); i += journalEntry {
		if err := j.insert(binary.LittleEndian.Uint64(payload[i:]), uint64(first)+uint64(i-journalPackHdr)); err != nil {
			return err
		}
	}
	return nil
}

func slotOf(key uint64, mask int) int { return int((key * 0x9E3779B97F4A7C15) >> 32 & uint64(mask)) }

// insert indexes the entry at off. The same prefix again is the same chunk
// stored again (a later pack, after the first went): the later one wins.
// Two chunks whose shas share 8 bytes would forget the first, only a lost
// reuse, as a lookup compares the whole sha.
func (j *chunkJournal) insert(key, off uint64) error {
	if (j.n+1)*4 > len(j.slots)*3 {
		if err := j.grow(); err != nil {
			return err
		}
	}
	mask := len(j.slots) - 1
	for i := slotOf(key, mask); ; i = (i + 1) & mask {
		s := &j.slots[i]
		if s.off == 0 {
			s.key, s.off = key, off
			j.n++
			return nil
		}
		if s.key == key {
			s.off = off
			return nil
		}
	}
}

func (j *chunkJournal) grow() error {
	n := max(1024, 2*len(j.slots))
	if err := j.reserve(int64(n) * 16); err != nil {
		return err
	}
	old := j.slots
	j.slots = make([]journalSlot, n)
	j.n = 0
	for _, s := range old {
		if s.off != 0 {
			// Doubling leaves more than enough room for the old entries:
			// reinsertion cannot allocate or need another admission.
			if err := j.insert(s.key, s.off); err != nil {
				panic(err)
			}
		}
	}
	oldBytes := len(old) * 16
	old = nil
	j.free(int64(oldBytes))
	return nil
}

// known looks a chunk up: its ref, if a try stored it.
func (j *chunkJournal) known(s Sha) (ChunkRef, bool) {
	key := binary.LittleEndian.Uint64(s[:])
	j.mu.Lock()
	if len(j.slots) == 0 || j.broken {
		j.mu.Unlock()
		return ChunkRef{}, false
	}
	mask := len(j.slots) - 1
	var off uint64
	for i := slotOf(key, mask); j.slots[i].off != 0; i = (i + 1) & mask {
		if j.slots[i].key == key {
			off = j.slots[i].off
			break
		}
	}
	if off == 0 {
		j.mu.Unlock()
		return ChunkRef{}, false
	}
	k := sort.Search(len(j.recs), func(i int) bool { return j.recs[i].off > int64(off) }) - 1
	if k < 0 {
		j.mu.Unlock()
		return ChunkRef{}, false
	}
	pack := j.recs[k].pack
	var e [journalEntry]byte
	var f *os.File
	switch o := int64(off); {
	case o >= j.bufOff:
		copy(e[:], j.buf[o-j.bufOff:])
	case j.inflight != nil && o >= j.inflightOff:
		copy(e[:], j.inflight[o-j.inflightOff:])
	default:
		f = j.f
	}
	j.mu.Unlock()
	if f != nil {
		// Written and never rewritten: read without the lock.
		if _, err := f.ReadAt(e[:], int64(off)); err != nil {
			return ChunkRef{}, false
		}
	}
	var r ChunkRef
	copy(r.Sha[:], e[:32])
	if r.Sha != s {
		return ChunkRef{}, false
	}
	r.Pack = pack
	r.Off = binary.LittleEndian.Uint64(e[32:])
	r.Stored = binary.LittleEndian.Uint32(e[40:])
	r.FrameRaw = binary.LittleEndian.Uint32(e[44:])
	r.At = binary.LittleEndian.Uint32(e[48:])
	r.Raw = binary.LittleEndian.Uint32(e[52:])
	return r, true
}

// add records one stored pack's chunks (ChunkedReq.OnStored): in memory,
// written by the flusher. It never blocks on I/O.
func (j *chunkJournal) add(refs []ChunkRef) error {
	if len(refs) == 0 {
		return nil
	}
	// One record per pack (a writer hands one pack at a time).
	for len(refs) > 0 {
		n := 1
		for n < len(refs) && n < journalPacksMax && refs[n].Pack == refs[0].Pack {
			n++
		}
		if err := j.addPack(refs[:n]); err != nil {
			if errors.Is(err, errJournalOff) {
				return nil
			}
			return err
		}
		refs = refs[n:]
	}
	return nil
}

func (j *chunkJournal) addPack(refs []ChunkRef) error {
	j.alloc.Lock()
	defer j.alloc.Unlock()
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.broken || j.full {
		return nil
	}
	l := journalPackHdr + journalEntry*len(refs)
	if err := j.reserve(int64(journalRecHdr + l)); err != nil {
		return err
	}
	rec := make([]byte, journalRecHdr, journalRecHdr+l)
	defer func() { n := cap(rec); rec = nil; j.free(int64(n)) }()
	rec = append(rec, refs[0].Pack[:]...)
	rec = binary.LittleEndian.AppendUint64(rec, uint64(time.Now().UnixNano()))
	rec = binary.LittleEndian.AppendUint32(rec, uint32(len(refs)))
	for _, r := range refs {
		rec = append(rec, r.Sha[:]...)
		rec = binary.LittleEndian.AppendUint64(rec, r.Off)
		rec = binary.LittleEndian.AppendUint32(rec, r.Stored)
		rec = binary.LittleEndian.AppendUint32(rec, r.FrameRaw)
		rec = binary.LittleEndian.AppendUint32(rec, r.At)
		rec = binary.LittleEndian.AppendUint32(rec, r.Raw)
	}
	binary.LittleEndian.PutUint32(rec, uint32(l))
	binary.LittleEndian.PutUint32(rec[4:], crc32.Checksum(rec[journalRecHdr:], castagnoli))

	if j.broken || j.full {
		return nil
	}
	if j.size == 0 {
		// The first record: the header goes first, and the file is made
		// by the flusher.
		if err := j.reserve(journalHeaderScratch); err != nil {
			return err
		}
		h := j.hdr.encode(time.Now().UnixNano())
		if err := j.growBuffer(len(h) + len(rec)); err != nil {
			j.free(journalHeaderScratch)
			return err
		}
		j.buf = append(j.buf, h...)
		j.size = int64(len(h))
		h = nil
		j.free(journalHeaderScratch)
	}
	if j.size+int64(len(rec)) > journalMaxBytes {
		j.full = true
		log.Printf("[vold] chunk journal %s: %d MiB, its most; a retry stores the rest of the commit again", j.path, journalMaxBytes>>20)
		return nil
	}
	if err := j.growBuffer(len(rec)); err != nil {
		return err
	}
	off := j.size
	j.buf = append(j.buf, rec...)
	j.size += int64(len(rec))
	// Once buffered, the complete record survives even if growing its lookup
	// index is refused. The writer fails this try, and the next replays it.
	if err := j.index(off, rec[journalRecHdr:]); err != nil {
		return err
	}
	if len(j.buf) >= journalFlushBytes && j.kick != nil {
		select {
		case j.kick <- struct{}{}:
		default:
		}
	}
	return nil
}

// growBuffer gives append explicit capacity so its allocation is charged
// first. A flusher can take the old buffer while reserve waits.
func (j *chunkJournal) growBuffer(extra int) error {
	if len(j.buf)+extra <= cap(j.buf) {
		return nil
	}
	n := max(journalFlushBytes, max(2*cap(j.buf), len(j.buf)+extra))
	if err := j.reserve(int64(n)); err != nil {
		return err
	}
	old := cap(j.buf)
	next := make([]byte, len(j.buf), n)
	copy(next, j.buf)
	j.buf = next
	j.free(int64(old))
	return nil
}

// begin starts the try's flusher; end stops it, writes what is left and
// makes it durable.
func (j *chunkJournal) begin() {
	j.kick, j.stop, j.done = make(chan struct{}, 1), make(chan struct{}), make(chan struct{})
	go func(kick, stop, done chan struct{}) {
		defer close(done)
		t := time.NewTicker(journalFlushEvery)
		defer t.Stop()
		for {
			select {
			case <-stop:
				return
			case <-kick:
			case <-t.C:
			}
			j.flush()
		}
	}(j.kick, j.stop, j.done)
}

func (j *chunkJournal) end() {
	if j.stop != nil {
		close(j.stop)
		<-j.done
		j.mu.Lock()
		j.kick, j.stop, j.done = nil, nil, nil
		j.mu.Unlock()
	}
	j.flush()
	j.mu.Lock()
	f := j.f
	j.mu.Unlock()
	if f != nil {
		if err := unix.Fdatasync(int(f.Fd())); err != nil {
			j.fail(err)
		}
	}
}

// flush writes the buffered records. One flush runs at a time (the
// flusher's, or end's once it stopped).
func (j *chunkJournal) flush() {
	j.mu.Lock()
	if j.broken || len(j.buf) == 0 {
		j.mu.Unlock()
		return
	}
	data, off, f := j.buf, j.bufOff, j.f
	j.inflight, j.inflightOff = data, off
	j.buf, j.bufOff = nil, off+int64(len(data))
	j.mu.Unlock()
	var err error
	if f == nil {
		f, err = os.OpenFile(j.path, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
	}
	if err == nil {
		_, err = f.WriteAt(data, off)
	}
	j.mu.Lock()
	if f != nil && j.f == nil {
		j.f = f
	}
	j.inflight = nil
	bytes := cap(data)
	data = nil
	j.free(int64(bytes))
	j.mu.Unlock()
	if err != nil {
		j.fail(err)
	}
}

// fail turns the journal off for the epoch: what it held is stored again.
func (j *chunkJournal) fail(err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.broken {
		log.Printf("[vold] chunk journal %s: %v; a retry stores the commit's chunks again", j.path, err)
	}
	j.broken = true
	j.buf, j.slots, j.n, j.recs = nil, nil, 0, nil
}

// prefetch returns, once, the packs a replayed journal names, in the order
// they were stored: a new process's store has claimed none of them.
func (j *chunkJournal) prefetch() ([]Sha, error) {
	j.alloc.Lock()
	defer j.alloc.Unlock()
	j.mu.Lock()
	defer j.mu.Unlock()
	if !j.replayed || j.prefetched || j.broken {
		return nil, nil
	}
	if err := j.reserve(int64(len(j.recs)) * 32); err != nil {
		return nil, err
	}
	j.prefetched = true
	out := make([]Sha, len(j.recs))
	for i, r := range j.recs {
		// claimPack already single-flights duplicates. Avoid an additional
		// unbounded map just to remove them from this request list.
		out[i] = r.pack
	}
	return out, nil
}

// memBytes includes backing capacities, in-flight writes and prefetch lists.
func (j *chunkJournal) memBytes() int64 {
	if j == nil {
		return 0
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.held
}

// remove deletes the journal, but only the file it wrote or replayed: a
// later mount's journal at the same path is not its to delete.
func (j *chunkJournal) remove() {
	if j == nil {
		return
	}
	j.mu.Lock()
	f := j.f
	j.f = nil
	j.broken = true
	j.buf, j.slots, j.n, j.recs = nil, nil, 0, nil
	j.mu.Unlock()
	if f != nil {
		if a, err := f.Stat(); err == nil {
			if b, err := os.Stat(j.path); err == nil && os.SameFile(a, b) {
				_ = os.Remove(j.path)
			}
		}
		f.Close()
	}
	j.unload()
}

func (j *chunkJournal) close() {
	if j == nil {
		return
	}
	j.mu.Lock()
	f := j.f
	j.f = nil
	j.broken = true
	j.mu.Unlock()
	if f != nil {
		f.Close()
	}
	j.unload()
}

// journal returns the epoch's chunk journal without materializing its index.
// Replay belongs to an admitted commit attempt. Under commitMu.
func (m *Mount) journal(e *epoch) *chunkJournal {
	e.jmu.Lock()
	defer e.jmu.Unlock()
	if e.journal == nil {
		e.journal = newChunkJournal(m.dir, journalHeader{Org: m.org(), VolumeID: m.st.VolumeID, CommitID: e.commitID, Epoch: e.id})
	}
	return e.journal
}

// dropJournal removes the epoch's journal once its commit landed. It
// returns with the file gone: the epoch's removal, which runs once the
// retired layer sets drain, may be dropping the same journal, and a caller
// that finds it already taken waits for that removal (jmu is held across
// it) rather than returning while the file is still on disk.
func (e *epoch) dropJournal(dir string) {
	e.jmu.Lock()
	defer e.jmu.Unlock()
	j := e.journal
	e.journal = nil
	if j == nil {
		e.removeOldJournal(dir)
	}
	j.remove()
}

// removeOldJournal removes the journal an earlier mount of the epoch left
// and this one never read, while the path still names that file. Under jmu.
func (e *epoch) removeOldJournal(dir string) {
	if e.oldJournal == nil {
		return
	}
	p := journalPath(dir, e.id)
	if b, err := os.Stat(p); err == nil && os.SameFile(e.oldJournal, b) {
		_ = os.Remove(p)
	}
	e.oldJournal = nil
}

// cleanJournals removes the chunk journals in dir no epoch of recs can use:
// one whose epoch is gone or has no commit yet, or whose header names
// another org, volume, commit or epoch. A mount open runs it.
func cleanJournals(dir, org, volumeID string, recs []epochRec) {
	paths, _ := filepath.Glob(filepath.Join(dir, "epoch-*.chunks"))
	for _, p := range paths {
		var id int
		if _, err := fmt.Sscanf(filepath.Base(p), "epoch-%d.chunks", &id); err != nil {
			continue
		}
		keep := false
		for _, r := range recs {
			if r.E != id || r.CommitID == "" || r.State == epActive {
				continue
			}
			if f, err := os.Open(p); err == nil {
				_, herr := readJournalHeader(bufio.NewReader(f), journalHeader{Org: org, VolumeID: volumeID, CommitID: r.CommitID, Epoch: id})
				f.Close()
				keep = herr == nil
			}
		}
		if !keep {
			log.Printf("[vold] %s: no epoch can use it; removed", p)
			_ = os.Remove(p)
		}
	}
}
