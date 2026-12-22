package main

import (
	"net"
	"testing"

	"github.com/mdlayher/vsock"
)

func TestIsHostVsockPeer(t *testing.T) {
	if !isHostVsockPeer(&vsock.Addr{ContextID: vsock.Host, Port: 1234}) {
		t.Fatal("expected host vsock.Addr (CID 2) to be accepted")
	}
	if !isHostVsockPeer(vsockAddr{cid: vsock.Host, port: 1234}) {
		t.Fatal("expected host vsockAddr (CID 2) to be accepted")
	}
	if isHostVsockPeer(&vsock.Addr{ContextID: 1, Port: 1234}) {
		t.Fatal("expected local loopback vsock.Addr (CID 1) to be rejected")
	}
	if isHostVsockPeer(vsockAddr{cid: 1, port: 1234}) {
		t.Fatal("expected local loopback vsockAddr (CID 1) to be rejected")
	}
	if isHostVsockPeer(&vsock.Addr{ContextID: 3, Port: 1234}) {
		t.Fatal("expected guest vsock.Addr (CID 3) to be rejected")
	}
	if !isHostVsockPeer(&net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 1}) {
		t.Fatal("expected non-vsock test transport addr to pass through")
	}
}
