package nodefs

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// A reply the guest kernel would refuse before matching it to its request
// (here an errno past 511, as a host file system's ENOTSUPP is) must still
// end that request: the guest's call gets EIO instead of waiting forever in
// request_wait_answer, unkillable. The hub fixes such a reply ("hub"); a
// reply refused anyway reaches the relay, which answers EIO itself
// ("relay").
func TestARefusedReplyStillAnswersTheGuest(t *testing.T) {
	root, _, b := pair(t, Options{})
	if err := os.WriteFile(filepath.Join(root, "f"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	ne := -int32(syscall.ENODATA)
	enodata := uint32(ne)
	bad := func(msg []byte) {
		if len(msg) >= 16 && binary.LittleEndian.Uint32(msg[4:]) == enodata {
			e := int32(-600)
			binary.LittleEndian.PutUint32(msg[4:], uint32(e))
		}
	}
	for _, stage := range []string{"hub", "relay"} {
		t.Run(stage, func(t *testing.T) {
			if stage == "hub" {
				testMangleReply.Store(&bad)
			} else {
				testMangleWire.Store(&bad)
			}
			defer func() { testMangleReply.Store(nil); testMangleWire.Store(nil) }()
			done := make(chan error, 1)
			go func() {
				_, err := unix.Getxattr(b.path("f"), "user.none", make([]byte, 64))
				done <- err
			}()
			select {
			case err := <-done:
				if !errors.Is(err, unix.EIO) {
					t.Fatalf("getxattr answered %v, want EIO", err)
				}
			case <-time.After(10 * time.Second):
				t.Fatal("getxattr got no answer: the request waits forever")
			}
		})
	}
}
