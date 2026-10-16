package regionalcache

import (
	"bufio"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"sort"
	"time"
)

// The liveset is the control plane's list of every chunk a live template or
// snapshot manifest references, as sorted 64-bit SHA prefixes (format in
// apps/api/src/cacheLiveset.ts). Applying it stamps each object this node
// holds live or dead, which only moves it between eviction ranks.
//
// It is applied without ever holding the list: the stream is sorted, so it is
// merged against this node's own objects one prefix shard at a time, and only
// that shard of this node's prefixes is in memory (one sixteenth of the index,
// 16 bytes an object). A prefix collision can only make a dead object look
// live. An object a pass misses (written mid-pass, or moved between ranks
// while being scanned) stays unchecked, which is unknown, never dead.

const (
	livesetMagic   = "PTLIVE01"
	livesetHeader  = 24
	livesetShards  = 16
	livesetBatch   = 4096
	livesetMaxSize = uint64(1) << 32
)

// LivesetResult is what one application did.
type LivesetResult struct {
	Epoch     uint32
	BuiltAt   time.Time
	Count     uint64
	Checked   int
	Live      int
	Dead      int
	DeadBytes int64
}

// ErrLivesetFormat is a liveset stream this node cannot trust. Nothing from a
// shard is applied until that whole shard has been read and verified.
var ErrLivesetFormat = errors.New("regional cache: malformed liveset")

func shaPrefix(sha string) uint64 {
	var v uint64
	for i := 0; i < 16 && i < len(sha); i++ {
		c := sha[i]
		switch {
		case c >= '0' && c <= '9':
			c -= '0'
		case c >= 'a' && c <= 'f':
			c = c - 'a' + 10
		default:
			c = 0
		}
		v = v<<4 | uint64(c)
	}
	return v
}

type shardItem struct {
	prefix uint64
	item   *evictionItem
}

// collectShard copies out this node's objects whose prefix falls in shard q,
// sorted by prefix, holding the mutex only one batch at a time.
func (s *Store) collectShard(q int) []shardItem {
	var out []shardItem
	for r := 0; r < int(numRanks); r++ {
		for i := 0; ; i += livesetBatch {
			s.mu.Lock()
			n := len(s.ranks[r])
			end := min(i+livesetBatch, n)
			for j := i; j < end; j++ {
				it := s.ranks[r][j]
				if p := shaPrefix(it.sha); int(p>>60) == q {
					out = append(out, shardItem{p, it})
				}
			}
			s.mu.Unlock()
			if end >= n {
				break
			}
		}
	}
	sort.Slice(out, func(a, b int) bool { return out[a].prefix < out[b].prefix })
	return out
}

// ApplyLiveset reads one liveset stream and stamps this node's objects.
// The epoch is committed (what LivesetEpoch reports and ranks use) only once
// the whole stream has been read and stamped; a failed or cut-off stream
// leaves the previous one in charge and the next fetch retries it in full.
func (s *Store) ApplyLiveset(ctx context.Context, r io.Reader) (res LivesetResult, err error) {
	br := bufio.NewReaderSize(r, 1<<20)
	var hdr [livesetHeader]byte
	if _, err := io.ReadFull(br, hdr[:]); err != nil {
		return LivesetResult{}, fmt.Errorf("%w: header: %v", ErrLivesetFormat, err)
	}
	if string(hdr[:8]) != livesetMagic {
		return LivesetResult{}, fmt.Errorf("%w: bad magic", ErrLivesetFormat)
	}
	builtAt := int64(binary.LittleEndian.Uint64(hdr[8:16]))
	count := binary.LittleEndian.Uint64(hdr[16:24])
	if builtAt <= 0 || builtAt > int64(^uint32(0)) || count == 0 || count > livesetMaxSize {
		return LivesetResult{}, fmt.Errorf("%w: built_at=%d count=%d", ErrLivesetFormat, builtAt, count)
	}
	res = LivesetResult{Epoch: uint32(builtAt), BuiltAt: time.Unix(builtAt, 0).UTC(), Count: count}

	s.mu.Lock()
	if res.Epoch <= s.live.epoch || (s.applying != 0 && res.Epoch <= s.applying) {
		s.mu.Unlock()
		return res, nil // already applied, older than what is, or being applied
	}
	s.applying = res.Epoch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		if s.applying == res.Epoch {
			s.applying = 0
			if err == nil {
				s.live = livesetState{epoch: res.Epoch, builtAt: builtAt, appliedAt: s.now()}
			}
		}
		s.mu.Unlock()
		if err == nil {
			// Ranks read the committed liveset, so re-file everything now.
			s.RerankAll(ctx)
		}
	}()

	var read uint64
	var last uint64
	var buf [8]byte
	next := func() (uint64, bool, error) {
		if read == count {
			return 0, false, nil
		}
		if _, err := io.ReadFull(br, buf[:]); err != nil {
			return 0, false, fmt.Errorf("%w: truncated after %d of %d: %v", ErrLivesetFormat, read, count, err)
		}
		v := binary.LittleEndian.Uint64(buf[:])
		if read > 0 && v <= last {
			return 0, false, fmt.Errorf("%w: not ascending at %d", ErrLivesetFormat, read)
		}
		last = v
		read++
		return v, true, nil
	}
	var pending uint64
	havePending := false
	for q := 0; q < livesetShards; q++ {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		items := s.collectShard(q)
		live := make([]bool, len(items))
		j := 0
		for {
			if !havePending {
				v, ok, err := next()
				if err != nil {
					return res, err // shard q is not applied
				}
				if !ok {
					break
				}
				pending, havePending = v, true
			}
			if int(pending>>60) != q {
				break // pending opens a later shard, so shard q is complete
			}
			for j < len(items) && items[j].prefix < pending {
				j++
			}
			for k := j; k < len(items) && items[k].prefix == pending; k++ {
				live[k] = true
			}
			havePending = false
		}
		s.stampShard(items, live, res.Epoch, builtAt, &res)
	}
	if havePending || read != count {
		return res, fmt.Errorf("%w: %d of %d prefixes consumed", ErrLivesetFormat, read, count)
	}
	s.mu.Lock()
	superseded := s.applying != res.Epoch
	s.mu.Unlock()
	if superseded {
		return res, fmt.Errorf("regional cache: liveset %d superseded while applying", res.Epoch)
	}
	return res, nil
}

func (s *Store) stampShard(items []shardItem, live []bool, epoch uint32, builtAt int64, res *LivesetResult) {
	for i := 0; i < len(items); i += livesetBatch {
		end := min(i+livesetBatch, len(items))
		s.mu.Lock()
		if s.applying != epoch {
			s.mu.Unlock()
			return // a newer liveset started applying
		}
		for k := i; k < end; k++ {
			it := items[k].item
			e, ok := s.entries[it.sha]
			if !ok || e.heapItem != it {
				continue
			}
			res.Checked++
			if live[k] {
				e.liveEpoch = epoch
				res.Live++
			} else if e.written < builtAt {
				e.deadEpoch = epoch
				res.Dead++
				res.DeadBytes += e.size
			}
			// Not reranked here: ranks follow the committed liveset, and
			// ApplyLiveset re-files every object once this one commits.
			s.entries[it.sha] = e
		}
		s.mu.Unlock()
	}
}

// RerankAll re-files every object under its current rank, in batches. Ranks
// depend on the liveset's age as well as on each object, so an expired
// liveset has to move objects that nothing else touched. It walks a copy of
// each prefix shard's items rather than heap positions: moving an item out of
// a heap reorders that heap, which would skip whatever landed in a position
// already visited.
func (s *Store) RerankAll(ctx context.Context) {
	for q := 0; q < livesetShards; q++ {
		items := s.collectShard(q)
		for i := 0; i < len(items); i += livesetBatch {
			if ctx.Err() != nil {
				return
			}
			end := min(i+livesetBatch, len(items))
			s.mu.Lock()
			for _, it := range items[i:end] {
				if e, ok := s.entries[it.item.sha]; ok && e.heapItem == it.item {
					s.rerankLocked(&e)
					s.entries[it.item.sha] = e
				}
			}
			s.mu.Unlock()
		}
	}
}

// LivesetEpoch is the built_at (unix seconds) of the last liveset applied,
// current or not, 0 for none: what a fetch asks the control plane to beat.
func (s *Store) LivesetEpoch() uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.live.epoch
}

func (s *Store) currentLivesetEpoch() uint32 {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.livesetCurrentLocked() {
		return 0
	}
	return s.live.epoch
}
