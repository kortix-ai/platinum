package volgw

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func healthGateway(t *testing.T) (*Gateway, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	g, err := New(Config{Store: volimg.NewMemStore()})
	if err != nil {
		t.Fatal(err)
	}
	if err := g.SetGrantKeys(map[string][]byte{"k1": pub}, "host-1"); err != nil {
		t.Fatal(err)
	}
	return g, priv
}

func grantFor(t *testing.T, priv ed25519.PrivateKey, org, vol string, ops ...string) string {
	t.Helper()
	now := time.Now().Unix()
	raw, err := json.Marshal(GrantClaims{Version: 1, HostID: "host-1", OrgID: org, VolumeID: vol, Ops: ops, Issued: now, Expires: now + 30})
	if err != nil {
		t.Fatal(err)
	}
	claims := base64.RawURLEncoding.EncodeToString(raw)
	sig := ed25519.Sign(priv, []byte(GrantPurpose+"\x00k1\x00"+claims))
	return "v1.k1." + claims + "." + base64.RawURLEncoding.EncodeToString(sig)
}

// What holds a volume's lock, since when and who waits behind it, read
// without taking the lock; a release clears it.
func TestLockStateNamesTheHolderAndItsWaiters(t *testing.T) {
	g, _ := healthGateway(t)
	if st := g.LockState("vol", time.Now()); st.Held || st.Waiters != 0 {
		t.Fatalf("a volume never locked: %+v", st)
	}
	release := g.lock("vol", "merge")
	waited := make(chan struct{})
	go func() {
		unlock := g.lock("vol", "write")
		// Signal only once the write has let go: closing first let the check
		// below see the lock still held by the write (Dev CP deploy, 2026-10-30).
		unlock()
		close(waited)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for g.LockState("vol", time.Now()).Waiters != 1 {
		if time.Now().After(deadline) {
			t.Fatal("the write never queued behind the merge")
		}
		time.Sleep(time.Millisecond)
	}
	st := g.LockState("vol", time.Now().Add(90*time.Second))
	if !st.Held || st.Op != "merge" || st.Waiters != 1 || st.HeldMs < 90_000 || st.Since == "" {
		t.Fatalf("held by the merge with one waiter: %+v", st)
	}
	if other := g.LockState("vol2", time.Now()); other.Held {
		t.Fatalf("another volume's lock is its own: %+v", other)
	}
	release()
	<-waited
	if st := g.LockState("vol", time.Now()); st.Held || st.Waiters != 0 || st.Op != "" {
		t.Fatalf("released: %+v", st)
	}
}

// GET health answers while the lock is held (it never waits for it), only
// for the volume its grant names, and lists that volume's upload plans.
func TestHealthRouteAnswersUnderAHeldLock(t *testing.T) {
	g, priv := healthGateway(t)
	now := time.Now()
	g.uploads.m["vu_a"] = &uploadState{id: "vu_a", org: "org", vol: "vol", commitID: "vc_a", expires: now.Add(time.Minute), used: now.Add(-time.Minute)}
	g.uploads.m["vu_b"] = &uploadState{id: "vu_b", org: "org", vol: "vol", commitID: "vc_b", expires: now.Add(time.Minute), used: now, ended: true}
	g.uploads.m["vu_c"] = &uploadState{id: "vu_c", org: "org", vol: "other", commitID: "vc_c", expires: now.Add(time.Minute), used: now}
	g.uploads.m["vu_x"] = &uploadState{id: "vu_x", org: "org", vol: "vol", commitID: "vc_x", expires: now.Add(-time.Second), used: now.Add(-time.Hour)}
	release := g.lock("vol", "upload_commit")
	defer release()

	h := g.Handler()
	get := func(grant string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/v1/vol-gw/health", nil)
		req.Header.Set("X-Pt-Vol-Grant", grant)
		rec := httptest.NewRecorder()
		done := make(chan struct{})
		go func() { h.ServeHTTP(rec, req); close(done) }()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("health waited for the volume lock")
		}
		return rec
	}
	rec := get(grantFor(t, priv, "org", "vol", "read"))
	if rec.Code != 200 {
		t.Fatalf("status %d: %s", rec.Code, rec.Body.String())
	}
	var got Health
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if !got.Lock.Held || got.Lock.Op != "upload_commit" {
		t.Fatalf("lock: %+v", got.Lock)
	}
	if len(got.Uploads) != 2 || got.Uploads[0].UploadID != "vu_a" || got.Uploads[1].UploadID != "vu_b" || !got.Uploads[1].Ended || got.Uploads[0].CommitID != "vc_a" {
		t.Fatalf("uploads of this volume, oldest use first: %+v", got.Uploads)
	}
	if _, ok := g.uploads.m["vu_x"]; !ok {
		t.Fatal("health swept an expired plan: it must only read")
	}
	if rec := get("v1.k1.bad.sig"); rec.Code != 403 {
		t.Fatalf("a bad grant is refused, got %d", rec.Code)
	}
}

// A bounded API write (lockCtx) is named as the holder too, and while it
// waits behind a merge it counts as a waiter until it gives up.
func TestLockStateCoversBoundedWaits(t *testing.T) {
	g, _ := healthGateway(t)
	unlock, err := g.lockCtx(context.Background(), "vol", "mutate", time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if st := g.LockState("vol", time.Now()); !st.Held || st.Op != "mutate" {
		t.Fatalf("held by the mutate: %+v", st)
	}
	gaveUp := make(chan error, 1)
	go func() {
		_, err := g.lockCtx(context.Background(), "vol", "write", 300*time.Millisecond)
		gaveUp <- err
	}()
	deadline := time.Now().Add(5 * time.Second)
	for g.LockState("vol", time.Now()).Waiters != 1 {
		if time.Now().After(deadline) {
			t.Fatal("the write never queued")
		}
		time.Sleep(time.Millisecond)
	}
	if err := <-gaveUp; err == nil {
		t.Fatal("the bounded write took a held lock")
	}
	if st := g.LockState("vol", time.Now()); st.Waiters != 0 || st.Op != "mutate" {
		t.Fatalf("a write that gave up still waits: %+v", st)
	}
	unlock()
	if st := g.LockState("vol", time.Now()); st.Held {
		t.Fatalf("released: %+v", st)
	}
}
