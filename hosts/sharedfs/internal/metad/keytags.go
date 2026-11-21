package metad

import (
	"bytes"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// Per-schema-tag KV traffic (profiling): every key is (prefix, vol, tag, ...);
// the FDB backend counts mutations, mutation bytes, point reads and range rows
// per tag so a hot storage team can be traced to the schema keys that feed it.
// Exposed by GET /keymap together with the storage servers each tag's last
// key lives on.

type tagCount struct {
	muts, mutBytes, gets, rangeReads, rangeRows, rangeBytes atomic.Int64
	mu                                                      sync.Mutex
	sample                                                  []byte // a recent key of this tag
}

var keyTags sync.Map // tag -> *tagCount

// keyTag names the schema element of key: the third tuple element (after
// prefix and volume); for "log" also the bucket. "?" for other keys.
func keyTag(key []byte) string {
	p, r, err := decodeStr(key)
	if err != nil {
		return "?"
	}
	if strings.HasSuffix(p, "-blob") { // small-file blobs: (prefix-blob)|sha256
		return "blob"
	}
	if _, r2, err := decodeStr(r); err == nil {
		r = r2
	} else if _, r2, err := decodeInt(r); err == nil { // short volume id
		r = r2
	} else {
		return "?"
	}
	t, r, err := decodeStr(r)
	if err != nil {
		return "?"
	}
	if t == "log" {
		if b, _, err := decodeInt(r); err == nil {
			return "log/" + strconv.Itoa(int(b))
		}
	}
	return t
}

// tagOf runs for every key the backend touches: it finds the raw bytes that
// decide the tag (first element's -blob suffix, the third element, and the
// log bucket) without decoding into strings, and looks them up in a map
// (no allocation on a hit); keyTag names it on a miss.
func tagOf(key []byte) *tagCount {
	raw := tagRaw(key)
	tagMu.RLock()
	c := tagByRaw[string(raw)]
	tagMu.RUnlock()
	if c != nil {
		return c
	}
	t := keyTag(key)
	v, _ := keyTags.LoadOrStore(t, &tagCount{})
	c = v.(*tagCount)
	tagMu.Lock()
	tagByRaw[string(raw)] = c
	tagMu.Unlock()
	return c
}

var (
	tagMu    sync.RWMutex
	tagByRaw = map[string]*tagCount{}
)

// tupEnd: the length of the tuple element at the start of b (string or
// int); -1 if neither.
func tupEnd(b []byte) int {
	if len(b) == 0 {
		return -1
	}
	switch {
	case b[0] == 0x02:
		for i := 1; i < len(b); i++ {
			if b[i] == 0 {
				if i+1 < len(b) && b[i+1] == 0xff {
					i++
					continue
				}
				return i + 1
			}
		}
		return -1
	case b[0] >= 0x14 && b[0] <= 0x1c:
		n := 1 + int(b[0]-0x14)
		if n > len(b) {
			return -1
		}
		return n
	}
	return -1
}

// tagRaw: the bytes keyTag's answer depends on (see tagOf).
func tagRaw(key []byte) []byte {
	n1 := tupEnd(key)
	if n1 < 0 || key[0] != 0x02 {
		return key[:0]
	}
	if bytes.HasSuffix(key[:n1-1], []byte("-blob")) {
		return key[:n1]
	}
	n2 := tupEnd(key[n1:])
	if n2 < 0 {
		return key[:0]
	}
	r := key[n1+n2:]
	n3 := tupEnd(r)
	if n3 < 0 || r[0] != 0x02 {
		return key[:0]
	}
	if n3 == 5 && string(r[1:4]) == "log" {
		if n4 := tupEnd(r[n3:]); n4 > 0 {
			return r[:n3+n4]
		}
	}
	return r[:n3]
}

func noteMut(key []byte, n int) {
	c := tagOf(key)
	c.muts.Add(1)
	c.mutBytes.Add(int64(n))
	if c.muts.Load()%64 == 1 {
		c.mu.Lock()
		c.sample = bytes.Clone(key)
		c.mu.Unlock()
	}
}

func keyTagsOut() map[string]map[string]int64 {
	out := map[string]map[string]int64{}
	keyTags.Range(func(k, v any) bool {
		c := v.(*tagCount)
		out[k.(string)] = map[string]int64{"muts": c.muts.Load(), "mut_bytes": c.mutBytes.Load(),
			"gets": c.gets.Load(), "range_reads": c.rangeReads.Load(), "range_rows": c.rangeRows.Load(),
			"range_bytes": c.rangeBytes.Load()}
		return true
	})
	return out
}

func keyTagSamples() map[string][]byte {
	out := map[string][]byte{}
	keyTags.Range(func(k, v any) bool {
		c := v.(*tagCount)
		c.mu.Lock()
		if c.sample != nil {
			out[k.(string)] = c.sample
		}
		c.mu.Unlock()
		return true
	})
	return out
}

// locator is implemented by backends that can name the storage servers of a key.
type locator interface {
	Locate(key []byte) ([]string, error)
	Shards(b, e []byte) ([][]byte, error)
}
