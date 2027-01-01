package main

// exec with max_output_bytes, through handle() on a real stream socket: the
// wire the host's vsock relay speaks. These compile against an agent without
// execcap.go too, which is how they were seen to fail without it (the field is
// then ignored and the whole output comes back).

import (
	"encoding/binary"
	"encoding/json"
	"io"
	"net"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"
)

// execOnce sends one exec request into handle() and returns the raw reply frame
// (without its length) and how many bytes it was.
func execOnce(t *testing.T, request map[string]any, keep bool) ([]byte, int64) {
	t.Helper()
	sock := filepath.Join(t.TempDir(), "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if c, err := ln.Accept(); err == nil {
			handle(c)
		}
	}()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() {
		_ = c.Close()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("handle() did not return after the connection closed")
		}
	}()
	_ = c.SetDeadline(time.Now().Add(60 * time.Second))
	b, _ := json.Marshal(request)
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(b)))
	if _, err := c.Write(append(hdr[:], b...)); err != nil {
		t.Fatalf("write: %v", err)
	}
	if _, err := io.ReadFull(c, hdr[:]); err != nil {
		t.Fatalf("read reply length: %v", err)
	}
	n := int64(binary.BigEndian.Uint32(hdr[:]))
	if !keep {
		if _, err := io.CopyN(io.Discard, c, n); err != nil {
			t.Fatalf("read reply: %v", err)
		}
		return nil, n
	}
	body := make([]byte, n)
	if _, err := io.ReadFull(c, body); err != nil {
		t.Fatalf("read reply: %v", err)
	}
	return body, n
}

func TestExecCappedOverTheCapAnswersSmall(t *testing.T) {
	// 3 MiB of output against a 1 MiB cap. Without the cap the reply is the
	// whole 3 MiB, which the host refuses as an oversized frame.
	body, n := execOnce(t, map[string]any{
		"op": "exec", "cmd": []string{"sh", "-c", "head -c 3145728 /dev/zero; echo done >&2"},
		"timeout_ms": 20000, "max_output_bytes": 1 << 20,
	}, true)
	if n > 4096 {
		t.Fatalf("reply over the cap is %d bytes, wanted a small output_too_large reply", n)
	}
	var r struct {
		OK             bool   `json:"ok"`
		Stdout         string `json:"stdout"`
		ExitCode       int    `json:"exit_code"`
		Error          string `json:"error"`
		OutputTooLarge bool   `json:"output_too_large"`
		OutputBytes    int64  `json:"output_bytes"`
	}
	if err := json.Unmarshal(body, &r); err != nil {
		t.Fatalf("reply %q: %v", body, err)
	}
	if r.OK || !r.OutputTooLarge || r.Error != "output_too_large" || r.OutputBytes < 3145728 || r.ExitCode != 0 || r.Stdout != "" {
		t.Fatalf("reply = %s, wanted ok:false output_too_large:true output_bytes>=3145728 exit_code:0 and no stdout", body)
	}
}

func TestExecCappedUnderTheCapIsTheUncappedReply(t *testing.T) {
	// Every byte class the JSON encoder treats differently, on both streams,
	// past several 1 MiB capture chunks. Under the cap the reply must be the
	// bytes an uncapped exec answers: the control plane parses either.
	script := `i=0; while [ $i -lt 3000 ]; do printf '<a href="x">&amp;\t\\ \001\177 é中😀\342\200\250\342\200\251 \377\300\200 %s\n' $i; i=$((i+1)); done; ` +
		`head -c 2500000 /dev/zero | tr '\0' 'y'; printf '\342\200' ; printf 'err \033[1m\342\200\251\n' >&2; exit 3`
	plain, _ := execOnce(t, map[string]any{"op": "exec", "cmd": []string{"sh", "-c", script}, "timeout_ms": 20000}, true)
	capped, _ := execOnce(t, map[string]any{"op": "exec", "cmd": []string{"sh", "-c", script}, "timeout_ms": 20000, "max_output_bytes": 64 << 20}, true)
	if string(plain) != string(capped) {
		t.Fatalf("capped reply (%d B) differs from the uncapped one (%d B)", len(capped), len(plain))
	}
	var r resp
	if err := json.Unmarshal(capped, &r); err != nil || r.ExitCode != 3 || len(r.Stdout) < 2500000 || r.Stderr == "" {
		t.Fatalf("reply: exit %d, %d B stdout, %q stderr, err %v", r.ExitCode, len(r.Stdout), r.Stderr, err)
	}
}

// allocDuring runs f and reports the bytes allocated meanwhile and the highest
// heap in use a 2 ms sampler saw.
func allocDuring(f func()) (alloc, peakHeap uint64) {
	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)
	var peak atomic.Uint64
	stop := make(chan struct{})
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		var m runtime.MemStats
		for {
			runtime.ReadMemStats(&m)
			if m.HeapInuse > peak.Load() {
				peak.Store(m.HeapInuse)
			}
			select {
			case <-stop:
				return
			case <-time.After(2 * time.Millisecond):
			}
		}
	}()
	f()
	close(stop)
	<-sampled
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	return after.TotalAlloc - before.TotalAlloc, peak.Load() - before.HeapInuse
}

func TestExecCappedLargeReplyHoldsAboutItsSize(t *testing.T) {
	if testing.Short() {
		t.Skip("233 MiB of output")
	}
	// The largest read measured: a 128 MiB base64-text file (178,956,972
	// bytes, base64 -w0 of 128 MiB) read back through `base64 < f` is
	// 241,748,892 bytes of stdout, a 244,888,525-byte reply once each newline
	// is escaped (~233.5 MiB). Under a 256 MiB cap it is sent whole, and the
	// agent allocates about its size (uncapped, a 175 MiB reply allocated
	// 1251 MiB: buffer growth, the string copy, json.Marshal's buffer).
	cmd := []string{"sh", "-c", "head -c 134217728 /dev/zero | base64 -w0 | base64"}
	const MiB = 1 << 20
	var n int64
	alloc, peak := allocDuring(func() {
		_, n = execOnce(t, map[string]any{"op": "exec", "cmd": cmd, "timeout_ms": 120000, "max_output_bytes": 256 * MiB}, false)
	})
	t.Logf("reply %d B (%.1f MiB) under a 256 MiB cap: %.0f MiB allocated, heap peak +%.0f MiB", n, float64(n)/MiB, float64(alloc)/MiB, float64(peak)/MiB)
	if n != 244_888_525 {
		t.Fatalf("reply %d B, wanted the whole 244888525-byte reply", n)
	}
	if alloc > uint64(n)*3/2 {
		t.Fatalf("a %d B reply allocated %d B, more than 1.5x its size", n, alloc)
	}
}

// A host that stops reading a large reply (its control plane cut the client
// off) closes the connection: the agent stops writing at once and lets the
// reply go, never blocking on a reader that is gone.
func TestExecCappedStopsWhenTheHostGoesAway(t *testing.T) {
	sock := filepath.Join(t.TempDir(), "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer ln.Close()
	done := make(chan struct{})
	go func() {
		defer close(done)
		if c, err := ln.Accept(); err == nil {
			handle(c)
		}
	}()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	b, _ := json.Marshal(map[string]any{"op": "exec", "cmd": []string{"sh", "-c", "head -c 67108864 /dev/zero | tr '\\0' a"}, "timeout_ms": 30000, "max_output_bytes": 128 << 20})
	var hdr [4]byte
	binary.BigEndian.PutUint32(hdr[:], uint32(len(b)))
	if _, err := c.Write(append(hdr[:], b...)); err != nil {
		t.Fatalf("write: %v", err)
	}
	_ = c.SetReadDeadline(time.Now().Add(30 * time.Second))
	if _, err := io.ReadFull(c, make([]byte, 1<<20)); err != nil {
		t.Fatalf("read the reply's first MiB: %v", err)
	}
	_ = c.Close()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the agent kept writing to a host that had gone away")
	}
}
