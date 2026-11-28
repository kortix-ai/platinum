//go:build linux

package client2

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// An O_APPEND write(2) reaches the client as ONE write, even when it starts
// inside a page and ends in the next one. The kernel splits a buffered write
// at the end of a page it does not hold, and the two halves of one append
// were then separate appends: another process's close on the same mount
// could publish the first half alone, and another mount's append landed
// between the halves (a shared log lost and tore acknowledged lines).
func TestFUSEAppendWriteCrossingAPageIsOneWrite(t *testing.T) {
	m := fuseMounts(t, 1)[0]
	p := filepath.Join(m, "log")
	if err := os.WriteFile(p, bytes.Repeat([]byte("#"), 4090), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(p, os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	ResetOpStats()
	if _, err := f.Write(bytes.Repeat([]byte("a"), 100)); err != nil { // bytes 4090..4189: two pages
		t.Fatal(err)
	}
	n := OpStats()["k:write"][0]
	f.Close()
	if n != 1 {
		t.Fatalf("one O_APPEND write(2) across a page boundary reached the client as %v writes", n)
	}
}

// Writers on two mounts append lines to one shared log past the inline
// limit, each line open/write/close, two writers per mount: every line is in
// the file once and whole.
func TestFUSESharedLogAppendsStayWhole(t *testing.T) {
	ms := fuseMounts(t, 2)
	p0 := filepath.Join(ms[0], "all.log")
	if err := os.WriteFile(p0, bytes.Repeat([]byte("#"), 9000), 0o644); err != nil {
		t.Fatal(err)
	}
	const per = 150
	var wg sync.WaitGroup
	for mi, m := range ms {
		for w := 0; w < 2; w++ {
			wg.Add(1)
			go func(path, tag string) {
				defer wg.Done()
				for i := 0; i < per; i++ {
					line := fmt.Sprintf("L %s %d %s\n", tag, i, strings.Repeat("x", 30+(i*37)%150))
					f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
					if err != nil {
						t.Errorf("open: %v", err)
						return
					}
					if _, err := f.Write([]byte(line)); err != nil {
						t.Errorf("write: %v", err)
					}
					if err := f.Close(); err != nil {
						t.Errorf("close: %v", err)
					}
				}
			}(filepath.Join(m, "all.log"), fmt.Sprintf("m%dw%d", mi, w))
		}
	}
	wg.Wait()
	var st syscall.Stat_t
	syscall.Stat(p0, &st)
	b, err := os.ReadFile(filepath.Join(ms[1], "all.log"))
	if err != nil {
		t.Fatal(err)
	}
	b = bytes.TrimLeft(b, "#")
	seen := map[string]int{}
	for _, ln := range strings.Split(strings.TrimSuffix(string(b), "\n"), "\n") {
		f := strings.Fields(ln)
		if len(f) != 4 || f[0] != "L" {
			t.Fatalf("torn line %q", ln)
		}
		seen[f[1]+" "+f[2]]++
	}
	for mi := range ms {
		for w := 0; w < 2; w++ {
			for i := 0; i < per; i++ {
				if k := fmt.Sprintf("m%dw%d %d", mi, w, i); seen[k] != 1 {
					t.Fatalf("line %s present %d times", k, seen[k])
				}
			}
		}
	}
}

// Reads after appends through the same O_APPEND|O_RDWR fd and through another
// fd on the same mount see the appended bytes; a shared mmap of the file
// still works.
func TestFUSEAppendReadBackAndMmap(t *testing.T) {
	m := fuseMounts(t, 1)[0]
	p := filepath.Join(m, "log")
	if err := os.WriteFile(p, []byte("head\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(p, os.O_RDWR|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	r, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	want := []byte("head\n")
	for i := 0; i < 50; i++ {
		line := []byte(fmt.Sprintf("line %d %s\n", i, strings.Repeat("y", i*97%300)))
		if _, err := f.Write(line); err != nil {
			t.Fatal(err)
		}
		want = append(want, line...)
		got := make([]byte, len(want))
		if n, err := f.ReadAt(got, 0); n != len(want) {
			t.Fatalf("read back on the appending fd: %d of %d bytes: %v", n, len(want), err)
		}
		if !bytes.Equal(got, want) {
			t.Fatalf("read back on the appending fd differs after append %d", i)
		}
		if n, err := r.ReadAt(got, 0); n != len(want) || !bytes.Equal(got, want) {
			t.Fatalf("read on another fd: %d of %d bytes (%v) after append %d", n, len(want), err, i)
		}
	}
	b, err := syscall.Mmap(int(f.Fd()), 0, len(want), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		t.Fatalf("shared mmap of an O_APPEND|O_RDWR fd: %v", err)
	}
	ok := bytes.Equal(b, want)
	syscall.Munmap(b)
	if !ok {
		t.Fatalf("mmap shows other bytes than were appended")
	}
}

// Small appends on one fd: a throughput number, not a bound.
func TestFUSEAppendSmallWritesThroughput(t *testing.T) {
	m := fuseMounts(t, 1)[0]
	f, err := os.OpenFile(filepath.Join(m, "tp.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	line := []byte(strings.Repeat("z", 99) + "\n")
	const n = 20000
	t0 := time.Now()
	for i := 0; i < n; i++ {
		if _, err := f.Write(line); err != nil {
			t.Fatal(err)
		}
	}
	w := time.Since(t0)
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	t.Logf("%d appends of 100 B: %v (%.0f appends/s), close %v", n, w.Round(time.Millisecond), n/w.Seconds(), time.Since(t0)-w)
}
