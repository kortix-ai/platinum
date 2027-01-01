package metad

import (
	"bytes"
	"encoding/hex"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/access"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/dedupe"
	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Small files' blob rows were one per sha for the whole cluster, and a
// chunk GET fell back to them whatever org it named: anything that could
// reach the chunk port (no "chunkcred") or held any org's credential read
// another org's small file by its digest. Rows are now per org; the
// legacy rows (written before) are served only to a member of the org the
// request names, or inside a transaction of a volume whose inode names it.
func TestSmallFileBlobsAreOrgScoped(t *testing.T) {
	e := newEnv(t, func(c *Config) { c.AccessSecret = testSecret }) // the rollout: chunkcred off
	other := asOtherHost(t, e)
	cred := func(vol, org string) string {
		now := time.Now()
		return testKeys.Sign(access.Claims{Host: "h1", Vol: vol, Mode: access.RW, Iat: now.Unix(), Exp: now.Add(time.Hour).Unix(), Nonce: "0011223344556677", Org: org})
	}
	credA, credB := cred("va", "orgA"), cred("vb", "orgB")
	a := e.dialCred("va", "h1/va", credA)
	b := e.dialCred("vb", "h1/vb", credB)
	write := func(c *tc, name string, data []byte) *wire2.Inode {
		cr := create(root, name)
		cr.Data, cr.Size = data, int64(len(data))
		in := c.ok(cr).Inode
		if in.C1 != shaHex(data) {
			t.Fatalf("%s not stored as a blob: %+v", name, in)
		}
		return in
	}
	secret := bytes.Repeat([]byte("org B's secret\n"), 40)
	shared := bytes.Repeat([]byte("the same in both orgs\n"), 40)
	write(b, "s", secret)
	write(a, "x", shared)
	write(b, "x", shared)
	get := func(sha, q, tok string) int { return chunkReq(t, other, "GET", "/chunk/"+sha+q, tok, nil) }

	sec := shaHex(secret)
	for _, c := range []struct{ q, tok string }{{"?o=orgA", credA}, {"", credA}, {"", ""}, {"?o=orgA", ""}} {
		if st := get(sec, c.q, c.tok); st != 404 {
			t.Fatalf("org B's small file read as %q (credential: %v): %d, want 404", c.q, c.tok != "", st)
		}
	}
	if st := get(sec, "?o=orgB", credB); st != 200 {
		t.Fatalf("org B reading its own small file: %d", st)
	}
	for _, c := range []struct{ q, tok string }{{"?o=orgA", credA}, {"?o=orgB", credB}} {
		if st := get(shaHex(shared), c.q, c.tok); st != 200 {
			t.Fatalf("identical content in %s: %d", c.q, st)
		}
	}

	// a blob row from before (the legacy key) of a file of org A
	old := bytes.Repeat([]byte("written before org rows\n"), 40)
	in := write(a, "old", old)
	raw, _ := hex.DecodeString(in.C1)
	if _, _, _, err := e.kv.Update(func(tx Tx) (any, error) {
		tx.Clear(e.s.orgBlobKey("orgA", raw))
		tx.Set(e.s.blobKey(raw), dedupe.EncodeFast(old))
		return nil, nil
	}); err != nil {
		t.Fatal(err)
	}
	if l := e.dialCred("va", "h1/va2", credA).look(root, "old"); l == nil || !bytes.Equal(l.Inline, old) {
		t.Fatalf("the volume's own legacy blob not read in its transaction: %+v", l)
	}
	if st := get(in.C1, "?o=orgA", credA); st != 200 {
		t.Fatalf("org A's credential on its legacy blob: %d", st)
	}
	for _, c := range []struct{ q, tok string }{{"?o=orgA", ""}, {"", ""}, {"", credA}} {
		if st := get(in.C1, c.q, c.tok); st != 404 {
			t.Fatalf("legacy blob read without proof of the org (%q, credential %v): %d, want 404", c.q, c.tok != "", st)
		}
	}
	if st := chunkReq(t, e.http, "GET", "/chunk/"+in.C1, "", nil); st != 200 {
		t.Fatalf("legacy blob from this host (the file API): %d", st)
	}
}
