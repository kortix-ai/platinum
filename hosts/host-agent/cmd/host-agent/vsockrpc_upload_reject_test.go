package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"
)

// A buffered Unix socket matches the guest transport: a refusal can already be
// queued when the peer closes, before the host gets to its first payload write.
// The body barrier makes that ordering deterministic without sleeping.
func TestRelayWriteFileUploadEarlyGuestReply(t *testing.T) {
	for _, reject := range []bool{true, false} {
		name := "rejection_survives_closed_write_side"
		if !reject {
			name = "premature_success_cannot_accept_unsent_payload"
		}
		t.Run(name, func(t *testing.T) {
			dir, err := os.MkdirTemp("/tmp", "pt-upload-")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.RemoveAll(dir) })
			target := dir + "/destination"
			if err := os.Mkdir(target, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(target+"/keep", []byte("unchanged"), 0600); err != nil {
				t.Fatal(err)
			}
			listener, err := net.Listen("unix", dir+"/guest.sock")
			if err != nil {
				t.Fatal(err)
			}
			defer listener.Close()
			frame := framedJSON(t, `{"op":"write_file","path":"`+target+`","size":1}`)
			closed := make(chan struct{})
			guestDone := make(chan error, 1)
			go func() {
				defer close(closed)
				guest, err := listener.Accept()
				if err != nil {
					guestDone <- err
					return
				}
				defer guest.Close()
				_ = guest.SetDeadline(time.Now().Add(3 * time.Second))
				header := make([]byte, len(frame))
				if _, err := io.ReadFull(guest, header); err != nil {
					guestDone <- err
					return
				}
				file, openErr := os.OpenFile(target, os.O_WRONLY|os.O_TRUNC, 0600)
				if openErr == nil {
					_ = file.Close()
					guestDone <- errors.New("fixture directory unexpectedly opened as a writable file")
					return
				}
				ack := map[string]any{"ok": true}
				if reject {
					ack = map[string]any{"ok": false, "error": openErr.Error()}
				}
				payload, err := json.Marshal(ack)
				if err == nil {
					err = writeAll(guest, framedJSON(t, string(payload)))
				}
				guestDone <- err
			}()
			relay, err := net.Dial("unix", dir+"/guest.sock")
			if err != nil {
				t.Fatal(err)
			}
			defer relay.Close()
			_ = relay.SetDeadline(time.Now().Add(3 * time.Second))
			body, source := io.Pipe()
			defer body.Close()
			sourceDone := make(chan error, 1)
			go func() {
				<-closed
				_, err := source.Write([]byte("x"))
				_ = source.Close()
				sourceDone <- err
			}()
			_, request, err := readWriteFileFrame(bytes.NewReader(frame))
			if err != nil || request == nil {
				t.Fatalf("fixture header: %v", err)
			}
			reply, relayErr := relayWriteFileUploadFrame(relay, frame, *request, body)
			if err := <-guestDone; err != nil {
				t.Fatalf("guest fixture: %v", err)
			}
			if err := <-sourceDone; err != nil {
				t.Fatalf("client fixture: %v", err)
			}
			if reject {
				if relayErr != nil {
					t.Errorf("real guest filesystem rejection lost behind upload transport error: %v", relayErr)
				} else {
					var ack struct {
						OK    bool   `json:"ok"`
						Error string `json:"error"`
					}
					if err := json.Unmarshal(reply[4:], &ack); err != nil {
						t.Fatal(err)
					}
					if ack.OK || !strings.Contains(ack.Error, target) {
						t.Errorf("guest refusal must identify the rejected destination: %+v", ack)
					}
				}
			} else if reply != nil || !(errors.Is(relayErr, syscall.EPIPE) || errors.Is(relayErr, syscall.ECONNRESET)) {
				t.Errorf("unsent payload accepted or write failure lost: reply=%q err=%v", reply, relayErr)
			}
			kept, err := os.ReadFile(target + "/keep")
			if err != nil || !bytes.Equal(kept, []byte("unchanged")) {
				t.Errorf("refused write changed the destination: %q, %v", kept, err)
			}
		})
	}
}

func TestRelayWriteFileUploadClientResetCannotBecomeGuestRefusal(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	_ = relay.SetDeadline(time.Now().Add(3 * time.Second))
	frame := framedJSON(t, `{"op":"write_file","path":"/tmp/x","size":1}`)
	_, request, err := readWriteFileFrame(bytes.NewReader(frame))
	if err != nil || request == nil {
		t.Fatalf("fixture header: %v", err)
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		header := make([]byte, len(frame))
		if _, err := io.ReadFull(guest, header); err == nil {
			_, _ = guest.Write(framedJSON(t, `{"ok":false,"error":"open /tmp/x: permission denied"}`))
		}
	}()
	reset := &net.OpError{Op: "read", Net: "tcp", Err: syscall.ECONNRESET}
	reply, err := relayWriteFileUploadFrame(relay, frame, *request, &erroringReader{err: reset})
	_ = relay.Close()
	<-done
	if reply != nil || !errors.Is(err, reset) {
		t.Fatalf("client reset replaced by guest reply: reply=%q err=%v", reply, err)
	}
}
