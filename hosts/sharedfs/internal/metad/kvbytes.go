package metad

import (
	"bytes"
	"encoding/binary"
)

// VolStats returns a volume's ("stat", name) counters (bytes, files).
func VolStats(kv KV, prefix, vol string) (map[string]int64, error) {
	k := existingKeys(kv, prefix, vol)
	out := map[string]int64{}
	_, err := kv.Read(func(tx Tx) (any, error) {
		for _, n := range []string{"bytes", "files"} {
			if b := must(tx.Get(k.stat(n))); len(b) == 8 {
				out[n] = int64(binary.LittleEndian.Uint64(b))
			}
		}
		return nil, nil
	})
	return out, err
}

// KVBytes sums key and value bytes of a volume per key class (the first
// tuple element after the volume prefix: "i", "d", "c", "log", ...).
// The classes "blob*" (small-file blobs) and "lb*" (chunk list blocks) are
// global ranges shared by every volume under prefix.
func KVBytes(kv KV, prefix, vol string) (map[string][3]int64, error) {
	k := existingKeys(kv, prefix, vol)
	b, e := k.all()
	out := map[string][3]int64{}
	for _, g := range []struct{ ks, cls string }{{"-blob", "blob*"}, {"-lb", "lb*"}} {
		// keys are the prefix + a raw 32-byte name: the range must include
		// names starting with 0xff (prefixRange's end would cut them)
		bb := pack(prefix + g.ks)
		be := cat(bb, bytes.Repeat([]byte{0xff}, 33))
		for {
			r, err := kv.Read(func(tx Tx) (any, error) { return tx.GetRange(bb, be, 2000).Get() })
			if err != nil {
				return nil, err
			}
			kvs := r.([]KVPair)
			for _, p := range kvs {
				v := out[g.cls]
				v[0]++
				v[1] += int64(len(p.Key))
				v[2] += int64(len(p.Value))
				out[g.cls] = v
			}
			if len(kvs) < 2000 {
				break
			}
			bb = append(append([]byte(nil), kvs[len(kvs)-1].Key...), 0)
		}
	}
	for {
		r, err := kv.Read(func(tx Tx) (any, error) { return tx.GetRange(b, e, 2000).Get() })
		if err != nil {
			return nil, err
		}
		kvs := r.([]KVPair)
		for _, p := range kvs {
			cls, _, err := decodeStr(p.Key[len(k.p):])
			if err != nil {
				cls = "?"
			}
			v := out[cls]
			v[0]++
			v[1] += int64(len(p.Key))
			v[2] += int64(len(p.Value))
			out[cls] = v
		}
		if len(kvs) < 2000 {
			return out, nil
		}
		b = append(append([]byte(nil), kvs[len(kvs)-1].Key...), 0)
	}
}
