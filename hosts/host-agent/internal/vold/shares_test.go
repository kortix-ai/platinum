//go:build linux

package vold

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs"
)

// The share server's grants and sockets, through the RPC: a socket is served
// only while it has a grant, a second listen keeps the socket it serves (so
// connections a restarted agent re-asks for are never touched), a socket
// whose file went is served anew, and grants that go stop the socket.
func TestSharesGrantsAndSockets(t *testing.T) {
	dir, err := os.MkdirTemp("", "vsh")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sh := NewShares(nodefs.Config{})
	defer sh.Close()
	rpc := filepath.Join(dir, "vold.sock")
	ln, err := net.Listen("unix", rpc)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: sh}
	go srv.Serve(ln)
	defer srv.Close()
	c := NewClient(rpc)
	ctx := context.Background()

	sock := filepath.Join(dir, "jail", "sbx_A", "vsock.sock_18050")
	if err := c.ShareListen(ctx, sock); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sock); !os.IsNotExist(err) {
		t.Fatalf("a socket with no grant is served: %v", err)
	}
	for _, bad := range []map[string][]ShareGrant{
		{"relative/vsock.sock_18050": {{ID: "a", Root: "/r"}}},
		{filepath.Join(dir, "other.sock"): {{ID: "a", Root: "/r"}}},
		{sock: {{ID: "", Root: "/r"}}},
		{sock: {{ID: "a", Root: "r"}}},
	} {
		if err := c.ShareGrants(ctx, bad); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	if err := c.ShareGrants(ctx, map[string][]ShareGrant{sock: {{ID: "vm_1", Root: dir}}}); err != nil {
		t.Fatal(err)
	}
	if err := c.ShareListen(ctx, sock); err != nil {
		t.Fatal(err)
	}
	st1, _ := os.Stat(sock)
	conn, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial the share socket: %v", err)
	}
	conn.Close()
	// Asked again (a restarted agent): the same socket file stays.
	if err := c.ShareListen(ctx, sock); err != nil {
		t.Fatal(err)
	}
	if st2, err := os.Stat(sock); err != nil || !os.SameFile(st1, st2) {
		t.Fatalf("a second listen replaced the socket: %v", err)
	}
	// The jail was recreated under it: served anew.
	os.Remove(sock)
	if err := c.ShareListen(ctx, sock); err != nil {
		t.Fatal(err)
	}
	if conn, err := net.Dial("unix", sock); err != nil {
		t.Fatalf("not served anew: %v", err)
	} else {
		conn.Close()
	}
	st, err := c.ShareStatus(ctx)
	if err != nil || st.Peers != 1 || len(st.Listening) != 1 || st.Listening[0] != sock {
		t.Fatalf("status %+v %v", st, err)
	}
	// Its grants go: the socket stops.
	if err := c.ShareGrants(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(sock); !os.IsNotExist(err) {
		t.Fatalf("socket left after its grants went: %v", err)
	}
	if st, _ := c.ShareStatus(ctx); st.Peers != 0 || len(st.Listening) != 0 {
		t.Fatalf("status after %+v", st)
	}
	if _, err := c.ShareClose(ctx, ShareCloseReq{}); err == nil {
		t.Fatal("a close naming nothing was accepted")
	}
}
