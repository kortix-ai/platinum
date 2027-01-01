package main

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
)

// A head with no end is refused once it passes the cap, instead of growing the
// agent's heap until the idle deadline; a body still streams unbounded.
func TestProxyHeadIsBoundedAndTheBodyIsNot(t *testing.T) {
	// No newline, ever: textproto would keep growing the line.
	endless := io.MultiReader(strings.NewReader("GET /"), strings.NewReader(strings.Repeat("a", 4<<20)))
	hc := newHeadCapReader(endless)
	br := bufio.NewReader(hc)
	hc.arm(maxProxyRequestHead)
	if _, err := http.ReadRequest(br); !errors.Is(err, errHeadTooLarge) {
		t.Fatalf("an endless request line: err = %v, want errHeadTooLarge", err)
	}

	// A huge header block is refused the same way.
	var big bytes.Buffer
	big.WriteString("GET / HTTP/1.1\r\nHost: x\r\n")
	for big.Len() < 2*maxProxyRequestHead {
		big.WriteString("X-Pad: " + strings.Repeat("b", 1000) + "\r\n")
	}
	big.WriteString("\r\n")
	hc = newHeadCapReader(&big)
	br = bufio.NewReader(hc)
	hc.arm(maxProxyRequestHead)
	if _, err := http.ReadRequest(br); err == nil {
		t.Fatal("a request head twice the cap was accepted")
	}

	// A normal request with an 8 MiB body: the head parses, the body arrives whole.
	body := strings.Repeat("c", 8<<20)
	wire := "POST /up HTTP/1.1\r\nHost: x\r\nContent-Length: " + strconv.Itoa(len(body)) + "\r\n\r\n" + body
	hc = newHeadCapReader(strings.NewReader(wire))
	br = bufio.NewReader(hc)
	hc.arm(maxProxyRequestHead)
	req, err := http.ReadRequest(br)
	hc.disarm()
	if err != nil {
		t.Fatalf("a normal request: %v", err)
	}
	got, err := io.ReadAll(req.Body)
	if err != nil || len(got) != len(body) {
		t.Fatalf("body: %d bytes, err %v; want %d", len(got), err, len(body))
	}

	// A response head from an origin, same rule at its own cap.
	resp := "HTTP/1.1 200 OK\r\nSet-Cookie: " + strings.Repeat("d", 2*maxProxyResponseHead) + "\r\n\r\n"
	hc = newHeadCapReader(strings.NewReader(resp))
	br = bufio.NewReader(hc)
	hc.arm(maxProxyResponseHead)
	if _, err := http.ReadResponse(br, nil); err == nil {
		t.Fatal("a response head twice the cap was accepted")
	}
}
