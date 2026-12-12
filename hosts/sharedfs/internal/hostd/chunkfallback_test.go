package hostd

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
)

// A chunk lives only on the metad that took its PUT (no peer copy): hostd,
// preferring another upstream, must find it there instead of answering 404,
// without moving its preference; a chunk no upstream has is still 404.
func TestChunkGetFallsBackOn404(t *testing.T) {
	r := newRig(t, 2, nil)
	data := bytes.Repeat([]byte("only on the second metad "), 400)
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	req, _ := newReq("PUT", "http://"+r.mdHTTP[1]+"/chunk/"+sha, data)
	resp, err := httpc.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("PUT to metad 2: %v %v", err, resp)
	}
	resp.Body.Close()
	if _, code := get("http://" + r.mdHTTP[0] + "/chunk/" + sha); code != 404 {
		t.Fatalf("metad 1 has the chunk (HTTP %d): the test needs separate stores", code)
	}
	b, code := get("http://" + r.hHTTP + "/chunk/" + sha)
	raw, verr := dedupe.Verify(sha, b)
	if code != 200 || verr != nil || !bytes.Equal(raw, data) {
		t.Fatalf("GET via hostd: HTTP %d, %v", code, verr)
	}
	if r.h.chunks.pref != 0 {
		t.Fatalf("a 404 fallback moved the preferred upstream to %d", r.h.chunks.pref)
	}
	if _, code := get("http://" + r.hHTTP + "/chunk/" + strings.Repeat("1", 64)); code != 404 {
		t.Fatalf("missing everywhere: HTTP %d, want 404", code)
	}
}
