package cas

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func swapFixture(t *testing.T) (*Materializer, string) {
	t.Helper()
	rootfs := filepath.Join(t.TempDir(), "rootfs.ext4")
	if err := os.WriteFile(rootfs, []byte("generation-1"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rootfs+".manifest-etag", []byte("etag-1"), 0o644); err != nil {
		t.Fatal(err)
	}
	return NewMaterializer(nil, "bucket", "prefix"), rootfs
}

func plainCopy(src string) func(string) error {
	return func(dst string) error {
		b, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		return os.WriteFile(dst, b, 0o644)
	}
}

func edit(content string) func(string) error {
	return func(tmp string) error { return os.WriteFile(tmp, []byte(content), 0o644) }
}

func mustRead(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func noTemp(t *testing.T, rootfs string) {
	t.Helper()
	if _, err := os.Stat(rootfs + ".prepared.tmp"); !os.IsNotExist(err) {
		t.Fatalf("temp copy left behind: %v", err)
	}
}

func TestSwapPreparedReplacesAnUnchangedFile(t *testing.T) {
	m, rootfs := swapFixture(t)
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), edit("generation-J"))
	if err != nil || !ok {
		t.Fatalf("swap: ok=%v err=%v", ok, err)
	}
	if got := mustRead(t, rootfs); got != "generation-J" {
		t.Fatalf("rootfs = %q, want the prepared copy", got)
	}
	if got := mustRead(t, rootfs+".manifest-etag"); got != "etag-1" {
		t.Fatalf("sidecar changed to %q", got)
	}
	noTemp(t, rootfs)
}

// A materialize of the same path in flight owns the file: whatever it
// publishes must win, so the prepared copy is thrown away.
func TestSwapPreparedYieldsToAnInflightMaterialize(t *testing.T) {
	m, rootfs := swapFixture(t)
	m.mu.Lock()
	m.inflight[rootfs] = &materializeJob{identity: "newer"}
	m.mu.Unlock()
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), edit("generation-J"))
	if err != nil || ok {
		t.Fatalf("swap during a materialize: ok=%v err=%v, want false/nil", ok, err)
	}
	if got := mustRead(t, rootfs); got != "generation-1" {
		t.Fatalf("rootfs = %q, the in-flight materialize's file was replaced", got)
	}
	noTemp(t, rootfs)
}

// The race the identity check exists for: a newer generation is published
// (new inode, new sidecar) while the copy of the old one is being prepared.
// Swapping then would put superseded bytes under the new generation's ETag.
func TestSwapPreparedRefusesASupersededCopy(t *testing.T) {
	m, rootfs := swapFixture(t)
	republish := func(tmp string) error {
		next := rootfs + ".next"
		if err := os.WriteFile(next, []byte("generation-2"), 0o644); err != nil {
			return err
		}
		if err := os.Rename(next, rootfs); err != nil {
			return err
		}
		if err := os.WriteFile(rootfs+".manifest-etag", []byte("etag-2"), 0o644); err != nil {
			return err
		}
		return edit("generation-J")(tmp)
	}
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), republish)
	if err != nil || ok {
		t.Fatalf("swap over a republished file: ok=%v err=%v, want false/nil", ok, err)
	}
	if got := mustRead(t, rootfs); got != "generation-2" {
		t.Fatalf("rootfs = %q, want the republished generation", got)
	}
	noTemp(t, rootfs)
}

// Same inode, but the sidecar moved on (a re-materialize that rewrote the
// sidecar without replacing the file is not something the copy may assume).
func TestSwapPreparedRefusesAChangedSidecar(t *testing.T) {
	m, rootfs := swapFixture(t)
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), func(tmp string) error {
		if err := os.WriteFile(rootfs+".manifest-etag", []byte("etag-2"), 0o644); err != nil {
			return err
		}
		return edit("generation-J")(tmp)
	})
	if err != nil || ok {
		t.Fatalf("swap after a sidecar change: ok=%v err=%v, want false/nil", ok, err)
	}
	if got := mustRead(t, rootfs); got != "generation-1" {
		t.Fatalf("rootfs = %q", got)
	}
}

func TestSwapPreparedRefusesAnEvictedFile(t *testing.T) {
	m, rootfs := swapFixture(t)
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), func(tmp string) error {
		if err := os.Remove(rootfs); err != nil {
			return err
		}
		return edit("generation-J")(tmp)
	})
	if err != nil || ok {
		t.Fatalf("swap after eviction: ok=%v err=%v, want false/nil", ok, err)
	}
	if _, err := os.Stat(rootfs); !os.IsNotExist(err) {
		t.Fatalf("an evicted template was resurrected: %v", err)
	}
	noTemp(t, rootfs)
}

func TestSwapPreparedRefusesAResizedCopy(t *testing.T) {
	m, rootfs := swapFixture(t)
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), edit("a different length"))
	if err == nil || ok {
		t.Fatalf("swap of a resized copy: ok=%v err=%v, want an error", ok, err)
	}
	if got := mustRead(t, rootfs); got != "generation-1" {
		t.Fatalf("rootfs = %q", got)
	}
	noTemp(t, rootfs)
}

func TestSwapPreparedCleansUpAFailedPrepare(t *testing.T) {
	m, rootfs := swapFixture(t)
	boom := errors.New("tune2fs failed")
	ok, err := m.SwapPrepared(rootfs, plainCopy(rootfs), func(string) error { return boom })
	if !errors.Is(err, boom) || ok {
		t.Fatalf("ok=%v err=%v, want the prepare error", ok, err)
	}
	noTemp(t, rootfs)
}

// A temp copy left by a crash mid-prepare is cleared rather than trusted.
func TestSwapPreparedIgnoresAStaleTemp(t *testing.T) {
	m, rootfs := swapFixture(t)
	if err := os.WriteFile(rootfs+".prepared.tmp", []byte("stale-crash-leftover"), 0o644); err != nil {
		t.Fatal(err)
	}
	appendOnly := func(dst string) error { // a copy that would inherit a leftover destination
		f, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o644)
		if err != nil {
			return err
		}
		defer f.Close()
		b, err := os.ReadFile(rootfs)
		if err != nil {
			return err
		}
		_, err = f.Write(b)
		return err
	}
	ok, err := m.SwapPrepared(rootfs, appendOnly, func(string) error { return nil })
	if err != nil || !ok {
		t.Fatalf("ok=%v err=%v", ok, err)
	}
	if got := mustRead(t, rootfs); got != "generation-1" {
		t.Fatalf("rootfs = %q, the stale temp leaked into the swap", got)
	}
}
