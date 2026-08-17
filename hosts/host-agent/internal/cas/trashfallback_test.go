package cas

import (
	"errors"
	"os"
	"path"
	"strings"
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

// A quarantine hit must escape the host's journal.
//
// Serving a chunk out of the trash means the control-plane sweep misjudged
// something that is still referenced. That is a fleet-wide fact about the
// sweep, not per-host noise, and the runbook for it currently says to SSH every
// host and grep for "served from quarantine" — evidence nobody collects. It is
// also the only warning available BEFORE the trash is ever reclaimed, at which
// point the same misjudgement is permanent.
//
// The default must stay a no-op, so importing this package never requires
// arranging a reporter.
func TestQuarantinePathReports(t *testing.T) {
	src, err := os.ReadFile("materialize.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	// Anchor on the CODE, not on prose: the same words appear in the comment
	// that explains why this branch is last.
	i := strings.Index(body, "trashKey := TrashChunkKey(")
	if i < 0 {
		t.Fatal("the quarantine fallback is gone — a chunk swept while referenced is now unrecoverable")
	}
	branch := body[i:]
	if !strings.Contains(branch, "served from quarantine") {
		t.Error("the quarantine fallback must still log what it did")
	}
	// Both outcomes must still ESCAPE the journal. The hit path now goes through
	// reportQuarantineHit, which aggregates a burst into one alert carrying a
	// count (2026-08-17: 30 recovered hits in a day, each raising its own Error,
	// which buried the corrupt-quarantine sibling). Aggregated is not the same as
	// silent — reportQuarantineHit still calls Report, and quarantinehit_test.go
	// pins that the first hit reports immediately and suppressed ones accumulate.
	//
	// The corrupt path is deliberately NOT aggregated: every instance names a
	// different lost chunk, so a count would hide which.
	reported := strings.Count(branch, "Report(") + strings.Count(branch, "reportQuarantineHit(")
	if reported < 2 {
		t.Error("both quarantine outcomes must be REPORTED, not only logged: a chunk served from " +
			"quarantine is proof the sweep took something still referenced, and one that fails " +
			"verification fails the materialize with the bytes in hand")
	}
	if !strings.Contains(branch, "reportQuarantineHit(") {
		t.Error("the quarantine HIT no longer goes through reportQuarantineHit — either it stopped " +
			"reporting, or it went back to one Error per recovered chunk")
	}
	if !strings.Contains(branch, `"cas-quarantine-corrupt"`) {
		t.Error("the corrupt-quarantine report is gone — real data loss would be silent")
	}
}

func TestReportDefaultsToNoOp(t *testing.T) {
	// Must not panic and must not require any wiring.
	Report(errors.New("x"), "test", map[string]string{"k": "v"})
}
