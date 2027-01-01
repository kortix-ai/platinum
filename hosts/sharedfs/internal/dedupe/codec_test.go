package dedupe

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"testing"
)

func name(b []byte) string { h := sha256.Sum256(b); return hex.EncodeToString(h[:]) }

func TestCodecRoundTrip(t *testing.T) {
	text := bytes.Repeat([]byte("package main\nfunc main() { println(\"hello\") }\n"), 30000)[:MaxRaw]
	rnd := make([]byte, 300<<10)
	rand.Read(rnd)
	magicRaw := append(append([]byte{}, Magic[:]...), text[:5000]...)
	for _, c := range []struct {
		n       string
		raw     []byte
		smaller bool
	}{{"text", text, true}, {"random", rnd, false}, {"empty", nil, false}, {"magic-prefixed", magicRaw, true}, {"tiny", []byte("x"), false}} {
		st := Encode(c.raw)
		if c.smaller && len(st) >= len(c.raw) {
			t.Errorf("%s: stored %d >= raw %d", c.n, len(st), len(c.raw))
		}
		got, err := Verify(name(c.raw), st)
		if err != nil || !bytes.Equal(got, c.raw) {
			t.Fatalf("%s: round trip: %v", c.n, err)
		}
	}
}

func TestCodecOldBareObjectsStillRead(t *testing.T) {
	old := bytes.Repeat([]byte("legacy chunk "), 1000)
	got, err := Verify(name(old), old) // a pre-codec object is the bare raw bytes
	if err != nil || !bytes.Equal(got, old) {
		t.Fatal(err)
	}
	// a pre-codec object that happens to start with the magic
	odd := append(append([]byte{}, Magic[:]...), 9, 9, 9)
	if got, err := Verify(name(odd), odd); err != nil || !bytes.Equal(got, odd) {
		t.Fatalf("magic-prefixed legacy: %v", err)
	}
}

func TestCodecCorruptionDetected(t *testing.T) {
	raw := bytes.Repeat([]byte("abcdefgh"), 50000)
	st := Encode(raw)
	for _, i := range []int{3, 4, 10, len(st) / 2, len(st) - 1} {
		bad := append([]byte{}, st...)
		bad[i] ^= 0x40
		if _, err := Verify(name(raw), bad); err == nil {
			t.Errorf("flip at %d not detected", i)
		}
	}
	if _, err := Verify(name(raw), st[:len(st)-3]); err == nil {
		t.Error("truncation not detected")
	}
	// wrong name
	if _, err := Verify(name([]byte("other")), st); err == nil {
		t.Error("wrong name accepted")
	}
}
