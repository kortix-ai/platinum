package cas

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"testing"
)

func TestCompactSeedPublishesExactNewVersion(t *testing.T) {
	seedCopyForTest(t)
	root := t.TempDir()
	data := bytes.Repeat([]byte{0x37}, ChunkSize)
	p := makeTestSeed(t, root, data) + seedSuffix
	raw, err := os.ReadFile(p + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var record seedRecord
	if err := json.Unmarshal(raw, &record); err != nil {
		t.Fatal(err)
	}
	copyFile := func(dst, src *os.File) error {
		info, err := src.Stat()
		if err != nil {
			return err
		}
		_, err = io.Copy(dst, io.NewSectionReader(src, 0, info.Size()))
		return err
	}
	rewrite := func(_ context.Context, path string, _ func() (bool, func())) (compactionResult, error) {
		b, err := os.ReadFile(path)
		if err != nil {
			return compactionResult{}, err
		}
		// An atomic new inode, just like the verified production compactor.
		tmp, err := os.CreateTemp(root, "rewrite")
		if err != nil {
			return compactionResult{}, err
		}
		defer os.Remove(tmp.Name())
		if _, err := tmp.Write(b); err != nil {
			tmp.Close()
			return compactionResult{}, err
		}
		if err := tmp.Chmod(0400); err != nil {
			tmp.Close()
			return compactionResult{}, err
		}
		tmp.Close()
		return compactionResult{}, os.Rename(tmp.Name(), path)
	}
	compactTemplateSeed(seedCompactionJob{p, record}, copyFile, func(string) (int, error) { return 100, nil }, rewrite)
	info, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if seedFingerprint(info) == record.Version {
		t.Fatal("seed inode not replaced")
	}
	raw, err = os.ReadFile(p + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var published seedRecord
	if err := json.Unmarshal(raw, &published); err != nil {
		t.Fatal(err)
	}
	if published.Version != seedFingerprint(info) {
		t.Fatal("record does not bind published inode")
	}
	if !bytes.Equal(mustReadSeed(t, p), data) {
		t.Fatal("seed bytes changed")
	}
	dst, err := os.CreateTemp(root, "restore")
	if err != nil {
		t.Fatal(err)
	}
	defer dst.Close()
	got, err := seedTemplate(context.Background(), root, dst, seedTestManifest(data))
	if err != nil || got == nil {
		t.Fatalf("compacted seed rejected: %v", err)
	}
	if !bytes.Equal(mustReadSeed(t, dst.Name()), data) {
		t.Fatal("restore differs")
	}
}

func mustReadSeed(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestCompactSeedFailuresPreservePublishedBytes(t *testing.T) {
	for _, mode := range []string{"stale", "clone", "inspect", "contiguous", "compact", "skipped", "replaced"} {
		t.Run(mode, func(t *testing.T) {
			seedCopyForTest(t)
			root := t.TempDir()
			data := bytes.Repeat([]byte{0x42}, ChunkSize)
			p := makeTestSeed(t, root, data) + seedSuffix
			original := mustReadSeed(t, p+".json")
			var record seedRecord
			if err := json.Unmarshal(original, &record); err != nil {
				t.Fatal(err)
			}
			if mode == "stale" {
				record.Version.Inode++
			}
			copyFile := func(dst, src *os.File) error {
				if mode == "stale" {
					t.Fatal("cloned stale seed")
				}
				if mode == "clone" {
					return errors.New("no reflink")
				}
				info, err := src.Stat()
				if err != nil {
					return err
				}
				_, err = io.Copy(dst, io.NewSectionReader(src, 0, info.Size()))
				return err
			}
			inspect := func(string) (int, error) {
				if mode == "inspect" {
					return 0, errors.New("no fiemap")
				}
				if mode == "contiguous" {
					return 1, nil
				}
				return 100, nil
			}
			compact := func(_ context.Context, path string, _ func() (bool, func())) (compactionResult, error) {
				if mode == "compact" {
					return compactionResult{}, errors.New("rewrite failed")
				}
				if mode == "skipped" {
					return compactionResult{skipped: "free_space"}, nil
				}
				if mode == "replaced" {
					tmp, err := os.CreateTemp(root, "new-seed")
					if err != nil {
						return compactionResult{}, err
					}
					tmp.Write(data)
					tmp.Close()
					return compactionResult{}, os.Rename(tmp.Name(), p)
				}
				t.Fatal("unexpected compaction")
				return compactionResult{}, nil
			}
			compactTemplateSeed(seedCompactionJob{p, record}, copyFile, inspect, compact)
			if !bytes.Equal(mustReadSeed(t, p), data) {
				t.Fatal("failure damaged published bytes")
			}
			if !bytes.Equal(mustReadSeed(t, p+".json"), original) {
				t.Fatal("failure replaced record")
			}
		})
	}
}
