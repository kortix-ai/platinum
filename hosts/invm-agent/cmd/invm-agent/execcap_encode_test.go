package main

import (
	"bytes"
	"encoding/json"
	"math/rand"
	"testing"
)

// The capped reply is written from the capture chunks, escaped on the way out.
// It must be exactly what json.Marshal writes for the same reply with the
// outputs as strings, whatever the bytes and wherever a chunk ends.
func TestWriteExecReplyIsJSONMarshalBytes(t *testing.T) {
	pieces := [][]byte{
		[]byte("plain ascii "), []byte("<>&"), []byte(`"\`), []byte("\b\f\n\r\t"), {0x00, 0x01, 0x1f, 0x7f},
		[]byte("é"), []byte("中"), []byte("😀"), []byte(" "), []byte(" "),
		{0x80}, {0xff}, {0xc3}, {0xe2, 0x80}, {0xf0, 0x9f, 0x98}, {0xc0, 0x80}, {0xed, 0xa0, 0x80}, []byte("AAAA"),
	}
	rng := rand.New(rand.NewSource(1))
	gen := func(n int) []byte {
		var b []byte
		for len(b) < n {
			b = append(b, pieces[rng.Intn(len(pieces))]...)
		}
		return b
	}
	defer func(old int) { execChunkBytes = old }(execChunkBytes)
	for _, chunk := range []int{4, 5, 7, 64, 1 << 20} {
		execChunkBytes = chunk
		for trial := 0; trial < 60; trial++ {
			stdout, stderr := gen(rng.Intn(3000)), gen(rng.Intn(300))
			if trial%7 == 0 {
				stdout = nil
			}
			if trial%5 == 0 {
				stderr = nil
			}
			capture := &execCapture{limit: 1 << 30}
			so, se := &execOut{capture: capture}, &execOut{capture: capture}
			// Written in pieces of every size, as a pipe hands them over.
			for _, w := range []struct {
				o *execOut
				b []byte
			}{{so, stdout}, {se, stderr}} {
				for rest := w.b; len(rest) > 0; {
					k := 1 + rng.Intn(9)
					if k > len(rest) {
						k = len(rest)
					}
					_, _ = w.o.Write(rest[:k])
					rest = rest[k:]
				}
			}
			d := execDone{exit: rng.Intn(3), timedOut: trial%4 == 0, so: so, se: se}
			var got, want bytes.Buffer
			if err := writeExecReply(&got, d, so.sealChunks(), se.sealChunks(), 0, 1<<30); err != nil {
				t.Fatal(err)
			}
			if err := writeFrame(&want, d.reply(string(stdout), string(stderr))); err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got.Bytes(), want.Bytes()) {
				t.Fatalf("chunk %d trial %d: capped reply differs from json.Marshal\n got %q\nwant %q", chunk, trial, got.Bytes(), want.Bytes())
			}
		}
	}
}

func TestWriteExecReplyOverTheLimitAfterEscaping(t *testing.T) {
	// 1000 raw bytes under a 2000 byte cap, but each escapes to six: the frame is
	// over the cap, so the small reply goes instead.
	capture := &execCapture{limit: 2000}
	so, se := &execOut{capture: capture}, &execOut{capture: capture}
	_, _ = so.Write(bytes.Repeat([]byte{0x01}, 1000))
	d := execDone{so: so, se: se}
	var got bytes.Buffer
	if err := writeExecReply(&got, d, so.sealChunks(), se.sealChunks(), 0, 2000); err != nil {
		t.Fatal(err)
	}
	var r struct {
		OK             bool  `json:"ok"`
		OutputTooLarge bool  `json:"output_too_large"`
		OutputBytes    int64 `json:"output_bytes"`
	}
	if got.Len() > 200 || json.Unmarshal(got.Bytes()[4:], &r) != nil || r.OK || !r.OutputTooLarge || r.OutputBytes <= 2000 {
		t.Fatalf("reply %q, wanted a small output_too_large reply", got.Bytes())
	}
}
