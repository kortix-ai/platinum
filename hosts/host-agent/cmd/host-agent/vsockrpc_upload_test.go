package main

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"testing"
)

func framedJSON(t *testing.T, raw string) []byte {
	t.Helper()
	buf := make([]byte, 4+len(raw))
	binary.BigEndian.PutUint32(buf[:4], uint32(len(raw)))
	copy(buf[4:], raw)
	return buf
}

func TestRelayWriteFileUploadStreamsExactPayloadAndReply(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	payload := []byte("bounded upload bytes")
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/x","size":20,"mode":420}`)
	body := append(header, payload...)
	done := make(chan error, 1)
	go func() {
		defer guest.Close()
		gotHeader := make([]byte, len(header))
		if _, err := io.ReadFull(guest, gotHeader); err != nil {
			done <- err
			return
		}
		if !bytes.Equal(gotHeader, header) {
			t.Errorf("guest header changed: %q", gotHeader)
			done <- nil
			return
		}
		gotPayload := make([]byte, len(payload))
		if _, err := io.ReadFull(guest, gotPayload); err != nil {
			done <- err
			return
		}
		if !bytes.Equal(gotPayload, payload) {
			t.Errorf("guest payload = %q", gotPayload)
		}
		_, err := guest.Write(framedJSON(t, `{"ok":true}`))
		done <- err
	}()
	reply, err := relayWriteFileUpload(relay, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("relay: %v", err)
	}
	if string(reply[4:]) != `{"ok":true}` {
		t.Fatalf("reply = %q", reply)
	}
	if err := <-done; err != nil {
		t.Fatalf("guest: %v", err)
	}
}

func TestRelayWriteFileUploadRejectsTruncationBeforeAcknowledgement(t *testing.T) {
	guest, relay := net.Pipe()
	defer guest.Close()
	defer relay.Close()
	header := framedJSON(t, `{"op":"write_file","path":"/tmp/x","size":4}`)
	done := make(chan struct{})
	go func() { defer close(done); _, _ = io.ReadAll(guest) }()
	if _, err := relayWriteFileUpload(relay, bytes.NewReader(append(header, 'x'))); err == nil {
		t.Fatal("accepted truncated upload")
	}
	_ = relay.Close()
	<-done
}
