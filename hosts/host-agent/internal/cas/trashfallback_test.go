package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path"
	"strings"
	"testing"
	"time"
)

// The quarantine namespace has to be a place the writer's dedup gate cannot see.
//
// ChunkAndUpload decides whether to upload by HEADing ChunkKey(), and nothing
// else. If these two prefixes ever overlap — if trash were nested UNDER chunks/,
// or if the sharding differed — two things break at once: the writer would see a
// quarantined object and skip its upload (publishing a manifest that points at
// bytes on their way out), and a LIST over chunks/ would sweep the trash it just
// wrote. So the separation is asserted here rather than left to a comment.
//
// What this file used to claim the separation buys — "that is what makes the
// sweep safe to race, a writer that dedups mid-sweep simply HEAD-misses and
// re-uploads" — is FALSE, and was measured false. It only describes the writer
// whose HEAD lands after the move. The writer whose HEAD lands before it HITS,
// skips its upload, and publishes a manifest owning nothing; a HEAD does not
// move LastModified, so the sweep's 48 h cutoff gave that re-reference no
// protection at all. Prod 2026-08-19: 27,866 of 27,875 quarantined-but-still-
// referenced SHAs had no live copy under chunks/ — the re-upload rescue reached
// 9, or 0.03% — and 822 of 1,642 template manifests referenced at least one.
//
// The race is closed on both sides now, neither of them here: ChunkAndUpload
// refreshes LastModified on a dedup hit so the reference is visible to the next
// classification, and Materializer.fetchChunk copies a verified quarantine hit
// back into chunks/. This separation remains a PRECONDITION for both — the
// refresh must not touch a trashed object, and the restore must have somewhere
// distinct to restore to — which is why the assertions below still stand.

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

// Serving from the trash must not be the STEADY STATE.
//
// A quarantine hit proves two things at once, and only at this line: the chunk
// is referenced (a manifest is being materialized from it right now) and the
// bytes are intact (decodeVerifyCache just checked them against the SHA). That
// is a stronger case for the chunk being live than the sweep ever had for it
// being garbage — so the reader puts it back.
//
// Without this, a chunk whose live copy was taken stays trash-dependent
// permanently: every future spawn re-walks the retry loop and the fallback, and
// the day anything reclaims chunks-trash/ — nothing does today, which is the
// only reason prod still boots — every template referencing it dies at once. 822
// of 1,642 prod template manifests are in that position. Each one that gets used
// now repairs itself.
func TestAVerifiedQuarantineHitRestoresTheLiveCopy(t *testing.T) {
	r := newRig(t, "tpl-quarantine-restore")
	raw := bytes.Repeat([]byte("a chunk the sweep should not have taken"), 700)
	sum := sha256.Sum256(raw)
	sha := hex.EncodeToString(sum[:])
	liveKey := ChunkKey(r.prefix, sha)
	trashKey := TrashChunkKey(r.prefix, sha)
	// Exactly the state a mid-sweep dedup leaves behind: bytes in the trash,
	// nothing under chunks/, and a manifest that points at chunks/.
	r.fake.put(trashKey, encodeChunk(raw))
	if r.fake.has(liveKey) {
		t.Fatal("test setup: the live copy must be absent")
	}

	data, source, err := r.m.fetchChunk(context.Background(), r.bucket, sha, len(raw), r.prefix)
	if err != nil {
		t.Fatalf("quarantine fallback failed: %v", err)
	}
	// The fallback itself is untouched — the caller still gets its bytes from
	// the trash on THIS read. The restore is repair, not the answer.
	if source != ChunkSourceTrash || !bytes.Equal(data, raw) {
		t.Fatalf("source=%v len=%d, want the verified quarantine bytes", source, len(data))
	}

	// The restore is asynchronous precisely so it cannot delay or fail the
	// materialize, so it is observed rather than awaited.
	deadline := time.Now().Add(5 * time.Second)
	for !r.fake.has(liveKey) {
		if time.Now().After(deadline) {
			t.Fatal("no live copy under chunks/ after a verified quarantine hit — this chunk stays trash-dependent " +
				"forever, and every future spawn pays the retry loop before finding it")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if n := r.fake.copyCount(); n != 1 {
		t.Fatalf("server-side copies = %d, want 1 — the restore must not stream a megabyte through this host", n)
	}
	if got, want := r.fake.etagOf(liveKey), r.fake.etagOf(trashKey); got != want {
		t.Fatalf("restored copy ETag %s != quarantined %s; the restore changed the object", got, want)
	}
	// Fresh LastModified is the other half of the repair: the restored object is
	// now inside the sweep's 48 h window instead of instantly re-classifiable.
	if age := time.Since(r.fake.mtime(liveKey)); age > time.Minute {
		t.Fatalf("restored chunk is already %s old — the next sweep sweeps it straight back", age)
	}
}
