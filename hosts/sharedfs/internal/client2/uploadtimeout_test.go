package client2

import (
	"bytes"
	"testing"
	"time"
)

// A publish whose upload takes longer than ReqTimeout in total (each chunk
// PUT well within it) succeeds: the timeout is per request, not per publish.
func TestUploadTimeoutPerChunk(t *testing.T) {
	f, err := RunFake("127.0.0.1:0", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	c, err := New(Config{Metad: f.Ops.Addr().String(), HTTP: f.HTTP.Addr().String(), Vol: "t", Cache: t.TempDir(), ID: "a", Mountpoint: "/x",
		ReqTimeout: 500 * time.Millisecond, NoLeases: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close(); f.Close() })
	ino := create(t, c, "big")
	data := rnd((putWidth + putWidth/2) * int(cs))
	f.PutDelay.Store(int64(300 * time.Millisecond)) // 1.5 × putWidth PUTs, putWidth wide: ~600 ms in all
	t0 := time.Now()
	writeAll(t, c, ino, 0, data)
	if d := time.Since(t0); d < 500*time.Millisecond {
		t.Fatalf("upload took %v: not longer than ReqTimeout, the test proves nothing", d)
	}
	f.PutDelay.Store(0)
	if got := readAll(t, c, "big"); !bytes.Equal(got, data) {
		t.Fatal("content")
	}
}
