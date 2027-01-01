package nodefs

import (
	"io"
	"log"
	"testing"

	"golang.org/x/sys/unix"
)

// A request already acknowledged to the relay must reach go-fuse even when
// the pair refuses it for a moment (ENOBUFS on a host short of memory):
// dropping it leaves the guest's request waiting forever.
func TestToFuseRetriesTransientRefusal(t *testing.T) {
	pair, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_SEQPACKET|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(pair[0])
	defer unix.Close(pair[1])
	// fail, not hang, if the request never arrives
	unix.SetsockoptTimeval(pair[0], unix.SOL_SOCKET, unix.SO_RCVTIMEO, &unix.Timeval{Sec: 2})

	refusals := 0
	pumpWrite = func(fd int, p []byte) (int, error) {
		if refusals < 3 {
			refusals++
			return 0, unix.ENOBUFS
		}
		return unix.Write(fd, p)
	}
	defer func() { pumpWrite = unix.Write }()

	s := &Session{teardown: make(chan struct{}), opts: Options{Logger: log.New(io.Discard, "", 0)}}
	c := &channel{s: s, pumpFd: pair[1]}
	req := []byte("a FUSE request")
	c.toFuse(req)

	buf := make([]byte, 64)
	n, err := unix.Read(pair[0], buf)
	if err != nil || string(buf[:n]) != string(req) {
		t.Fatalf("go-fuse got %q, %v; want the request after %d refusals", buf[:n], err, refusals)
	}
	if refusals != 3 {
		t.Fatalf("refusals = %d, want 3", refusals)
	}
}

// A session that is tearing down does not spin on a refusing pair.
func TestToFuseStopsAtTeardown(t *testing.T) {
	pumpWrite = func(int, []byte) (int, error) { return 0, unix.ENOBUFS }
	defer func() { pumpWrite = unix.Write }()
	s := &Session{teardown: make(chan struct{}), opts: Options{Logger: log.New(io.Discard, "", 0)}}
	close(s.teardown)
	(&channel{s: s, pumpFd: -1}).toFuse([]byte("x"))
}
