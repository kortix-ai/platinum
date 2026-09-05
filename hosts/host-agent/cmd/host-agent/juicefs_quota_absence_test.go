package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func juicefsQuotaInventoryFixture(key string) []byte {
	return []byte("+---------+------+-------+------+--------+-------+-------+\n" +
		"| Path/ID | Size | Used | Use% | Inodes | IUsed | IUse% |\n" +
		"+---------+------+-------+------+--------+-------+-------+\n" +
		"| " + key + " | 1.0 GiB | 0 B | 0% | 1000 | 0 | 0% |\n" +
		"+---------+------+-------+------+--------+-------+-------+\n")
}

func TestJuiceFSMissingQuotaPathRequiresCompleteMetadataInventory(t *testing.T) {
	old := juicefsQuotaRemovalCommand
	t.Cleanup(func() { juicefsQuotaRemovalCommand = old })
	canonical := "/orgs/org_test/volumes/vol_deleted/live"
	for _, tc := range []struct {
		name    string
		out     []byte
		listErr error
		ok      bool
	}{
		{"empty metadata", nil, nil, true},
		{"other path", juicefsQuotaInventoryFixture("/unrelated/live"), nil, true},
		{"remaining path", juicefsQuotaInventoryFixture(canonical), nil, false},
		{"pathless inode", juicefsQuotaInventoryFixture("inode:743"), nil, false},
		{"lost list", nil, errors.New("private backend failure"), false},
		{"partial list", []byte("| Path/ID | Size | Used | Use% | Inodes | IUsed | IUse% |\n"), nil, false},
		{"unknown stdout", []byte("private provider output"), nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			gets, lists := 0, 0
			juicefsQuotaRemovalCommand = func(_ context.Context, _ juicefsConfig, args ...string) ([]byte, error) {
				if len(args) > 1 && args[0] == "quota" && args[1] == "get" {
					gets++
					return nil, &juicefsCommandError{class: juicefsCommandFailureNotFound}
				}
				if len(args) != 3 || args[0] != "quota" || args[1] != "list" {
					t.Fatal("fallback did not inspect complete metadata quota inventory")
				}
				lists++
				return tc.out, tc.listErr
			}
			err := juicefsQuotaPathRemoved(juicefsConfig{}, canonical)
			if (err == nil) != tc.ok || gets != 1 || lists != 1 {
				t.Fatalf("unexpected missing-path proof: err=%v get=%d list=%d", err, gets, lists)
			}
			if err != nil && (strings.Contains(err.Error(), canonical) || strings.Contains(err.Error(), "private") || !juicefsIsPostEffectUncertain(err)) {
				t.Fatal("unproven quota result lost bounded uncertainty or leaked details")
			}
		})
	}
}

func TestJuiceFSUnknownQuotaFailureCannotBeReplacedByListAbsence(t *testing.T) {
	old := juicefsQuotaRemovalCommand
	t.Cleanup(func() { juicefsQuotaRemovalCommand = old })
	juicefsQuotaRemovalCommand = func(_ context.Context, _ juicefsConfig, args ...string) ([]byte, error) {
		if args[1] != "get" {
			t.Fatal("unknown metadata failure was treated as a missing path")
		}
		return nil, &juicefsCommandError{class: juicefsCommandFailureUnknown}
	}
	if err := juicefsQuotaPathRemoved(juicefsConfig{}, "/safe/path"); err == nil {
		t.Fatal("unknown quota read was treated as proven absence")
	}
}

func TestJuiceFSSuccessfulCommandPayloadExcludesProviderDiagnostics(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("metadata secret ownership requires the Linux root test container")
	}
	dir := t.TempDir()
	password := filepath.Join(dir, "metadata-password")
	if err := os.WriteFile(password, []byte("test-only-password"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "juicefs"), []byte("#!/bin/sh\nprintf 'private provider diagnostic\\n' >&2\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	out, err := juicefsCommand(context.Background(), juicefsConfig{MetaPasswordFile: password}, "quota", "list", "test-metadata")
	if err != nil || len(out) != 0 {
		t.Fatalf("successful quota stdout was polluted by diagnostic stderr: err=%v bytes=%d", err, len(out))
	}
}
