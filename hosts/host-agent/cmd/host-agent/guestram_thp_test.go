package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestGuestRAMHugePagesOnlyWithTheFlag(t *testing.T) {
	old := thpRoot
	t.Cleanup(func() { thpRoot = old })
	for _, c := range []struct {
		flag          string
		shmem, defrag string
	}{
		{"", "never", "madvise"},
		{"0", "never", "madvise"},
		{"1", "advise", "defer"},
	} {
		dir := t.TempDir()
		thpRoot = dir
		for f, v := range map[string]string{"shmem_enabled": "never", "defrag": "madvise"} {
			if err := os.WriteFile(filepath.Join(dir, f), []byte(v), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		t.Setenv("PT_GUEST_RAM_THP", c.flag)
		tuneGuestRAMHugePages()
		for f, want := range map[string]string{"shmem_enabled": c.shmem, "defrag": c.defrag} {
			got, _ := os.ReadFile(filepath.Join(dir, f))
			if string(got) != want {
				t.Fatalf("PT_GUEST_RAM_THP=%q: %s = %q, want %q", c.flag, f, got, want)
			}
		}
	}
}
