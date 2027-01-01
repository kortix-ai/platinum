package main

import (
	"encoding/binary"
	"encoding/json"
	"net"
	"testing"
	"time"
)

// A guest names a frame's length; the vol helper refuses one past
// volHelperMaxFrame before allocating it, and caps its connections.
func TestVolHelperFrameAndConnectionBounds(t *testing.T) {
	h := &volHelperListener{tokens: 10, last: time.Now()}

	// A 1 GiB length prefix: the connection is closed, nothing is read or answered.
	guest, host := net.Pipe()
	done := make(chan struct{})
	go func() { h.handle("sbx_test", host); close(done) }()
	hdr := make([]byte, 4)
	binary.BigEndian.PutUint32(hdr, 1<<30)
	_ = guest.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := guest.Write(hdr); err != nil {
		t.Fatalf("write header: %v", err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("a 1 GiB frame was not refused")
	}
	guest.Close()
	if h.conns != 0 {
		t.Fatalf("conns = %d after the connection closed, want 0", h.conns)
	}

	// Past the cap a connection is answered rate_limited (the guest retries), and
	// past twice the cap it is dropped unread.
	h.conns = volHelperMaxConns
	guest, host = net.Pipe()
	done = make(chan struct{})
	go func() { h.handle("sbx_test", host); close(done) }()
	_ = guest.SetDeadline(time.Now().Add(5 * time.Second))
	b, _ := json.Marshal(volHelperReq{Op: "vol.status"})
	binary.BigEndian.PutUint32(hdr, uint32(len(b)))
	if _, err := guest.Write(append(hdr, b...)); err != nil {
		t.Fatalf("write request: %v", err)
	}
	var resp volHelperResp
	if err := readJSON(guest, &resp, 5*time.Second); err != nil {
		t.Fatalf("read answer: %v", err)
	}
	if resp.OK || resp.Code != "rate_limited" {
		t.Fatalf("over the cap: %+v, want rate_limited", resp)
	}
	<-done
	guest.Close()
	if h.conns != volHelperMaxConns {
		t.Fatalf("conns = %d, want %d (the refused one released)", h.conns, volHelperMaxConns)
	}
	h.conns = 2 * volHelperMaxConns
	if got := h.enter(); got != 2 {
		t.Fatalf("enter past twice the cap = %d, want 2 (drop)", got)
	}
}
