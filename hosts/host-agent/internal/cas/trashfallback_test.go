package cas

import (
	"path"
	"testing"
)

// The quarantine namespace has to be a place the writer's dedup gate cannot see.
//
// ChunkAndUpload decides whether to upload by HEADing ChunkKey(), and nothing
// else. That is what makes the control plane's sweep safe to race: it moves a
// chunk it believes is unreferenced to TrashChunkKey() instead of deleting it,
// and a writer that dedups onto that chunk mid-sweep simply HEAD-misses under
// chunks/ and re-uploads from its own local source. A live copy reappears with
// no coordination, and the manifest it publishes is correct.
//
// If these two prefixes ever overlap — if trash were nested UNDER chunks/, or if
// the sharding differed — that argument collapses: the writer would either see a
// quarantined object and skip its upload (publishing a manifest that points at
// bytes on their way out), or a LIST over chunks/ would sweep the trash it just
// wrote. So the separation is asserted here rather than left to a comment.

func TestTrashKeyIsOutsideTheDedupNamespace(t *testing.T) {
	const sha = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	live := ChunkKey("local", sha)
	trash := TrashChunkKey("local", sha)

	if live == trash {
		t.Fatalf("live and quarantine keys must differ: %s", live)
	}
	// The writer's HEAD is over chunks/. A quarantined object must not fall
	// inside it, or dedup would see it.
	livePrefix := path.Join("local", ChunkKeyPrefix) + "/"
	if len(trash) >= len(livePrefix) && trash[:len(livePrefix)] == livePrefix {
		t.Fatalf("quarantine key %s sits inside the dedup namespace %s", trash, livePrefix)
	}
	// And the sweep's LIST is over chunks/ — the trash must not be swept by it.
	trashPrefix := path.Join("local", TrashChunkKeyPrefix) + "/"
	if len(live) >= len(trashPrefix) && live[:len(trashPrefix)] == trashPrefix {
		t.Fatalf("live key %s sits inside the quarantine namespace %s", live, trashPrefix)
	}
}

func TestTrashKeyShardsIdenticallyToLive(t *testing.T) {
	// Same 2-char sharding, so the trash inherits the bounded-cardinality
	// property that keeps a single prefix from being hammered.
	const sha = "ff00000000000000000000000000000000000000000000000000000000000000"
	want := path.Join("local", TrashChunkKeyPrefix, "ff", sha)
	if got := TrashChunkKey("local", sha); got != want {
		t.Fatalf("TrashChunkKey = %s, want %s", got, want)
	}
}

func TestTrashKeyHonoursAnEmptyPrefix(t *testing.T) {
	// A deployment with no PT_S3_PREFIX must not grow a leading slash, which
	// would silently create a distinct (and un-swept) key space.
	const sha = "abc0000000000000000000000000000000000000000000000000000000000000"
	if got := TrashChunkKey("", sha); got != path.Join(TrashChunkKeyPrefix, "ab", sha) {
		t.Fatalf("TrashChunkKey with empty prefix = %s", got)
	}
}
