package metad

import "testing"

// tagOf's raw fast path must name every key as keyTag does.
func TestTagRawMatchesKeyTag(t *testing.T) {
	k := newKeys("pfx", "vol1")
	ks := [][]byte{k.inode(5), k.dent(1, "a\x00b"), k.logPrefix(3), cat(k.logPrefix(12), []byte{1, 2, 3}),
		k.vhist(kI, uint64(9)), cat(pack("pfx-blob"), []byte{1, 2}), k.op("c", "e", 7), k.stat("files"),
		{0x01, 0x02}, nil, pack("x"), cat(pack("pfx"), []byte{0x15, 7}, pack("lease", uint64(3)))}
	for _, key := range ks {
		if got, want := tagOf(key), tagOf(key); got != want {
			t.Fatalf("unstable")
		}
		v, _ := keyTags.Load(keyTag(key))
		if v.(*tagCount) != tagOf(key) {
			t.Fatalf("key %q: tag %q mismatch", key, keyTag(key))
		}
	}
}
