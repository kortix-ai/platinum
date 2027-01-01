package main

// What a root disk's save adds before its acknowledgement when it is format
// 2: the file index, built inline for the chunk plan (a format 1 root builds
// it after the ack, asyncindex.go). The study runs the daemon's own index
// builder (volIndexer) over a real ext4 image for the commits a root disk
// makes: a few new small files (the journal, logs), a package install of
// thousands of files, and a large one.
//
//	PT_VOLFS_TEST_HELPER=/tmp/vr/pt-volfs PT_ROOTINDEX_BENCH=1 \
//	  go test -run '^TestRootInlineIndexBench$' -v ./cmd/host-agent
//
// PT_ROOTINDEX_FILES is a comma list of new-file counts (default
// "40,2000,20000,50000"); PT_ROOTINDEX_RUNS the repeats of each (3).

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/vold"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

func TestRootInlineIndexBench(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" || os.Getenv("PT_ROOTINDEX_BENCH") == "" {
		t.Skip("set PT_VOLFS_TEST_HELPER and PT_ROOTINDEX_BENCH=1")
	}
	var counts []int
	for _, s := range strings.Split(envOr("PT_ROOTINDEX_FILES", "40,2000,20000,50000"), ",") {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil {
			t.Fatal(err)
		}
		counts = append(counts, n)
	}
	runs := cmEnvInt("PT_ROOTINDEX_RUNS", 3)
	ctx := context.Background()
	const org, vol = "org_rootidx", "vol_rootidx"
	dir := t.TempDir()
	baseImg := filepath.Join(dir, "base.img")
	// A root image of a few thousand files, as a template seed's.
	const size = int64(4 << 30)
	if out, err := exec.Command(helper, "mkfs", "--size", fmt.Sprint(size), "--out", baseImg).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(baseImg, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	cmPopulate(t, helper, f, "base", 3000, 1)
	f.Close()

	st := &cmStore{MemStore: volimg.NewMemStore()}
	x := volIndexer{st: st}
	fb, err := os.Open(baseImg)
	if err != nil {
		t.Fatal(err)
	}
	defer fb.Close()
	const c1 = "vc_01J00000000000000000000001"
	tFull := time.Now()
	r1, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: c1, Image: cmView{fb}, Helper: helper, Files: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("seed index: full build of the base image in %s (%d files)", time.Since(tFull).Round(time.Millisecond), r1.FileCount)
	ref1 := vold.CommitRef{CommitID: c1, IndexSha: fmt.Sprintf("%x", sha256.Sum256(r1.Root)), SizeBytes: size}

	for _, n := range counts {
		img := filepath.Join(dir, fmt.Sprintf("img-%d", n))
		if out, err := exec.Command("cp", "--sparse=always", baseImg, img).CombinedOutput(); err != nil {
			t.Fatalf("cp: %v %s", err, out)
		}
		w, err := os.OpenFile(img, os.O_RDWR, 0)
		if err != nil {
			t.Fatal(err)
		}
		cmPopulate(t, helper, w, "new", n, 2)
		w.Close()
		_, ext := cmDiff(t, baseImg, img, size/4096)
		blk := map[int64]bool{}
		for _, e := range ext {
			for b := e.Off >> 20; b <= (e.Off+e.Len-1)>>20; b++ {
				blk[b] = true
			}
		}
		fi, err := os.Open(img)
		if err != nil {
			t.Fatal(err)
		}
		var ds []time.Duration
		var changed, files int
		for i := 0; i < runs; i++ {
			id := fmt.Sprintf("vc_01J%024d", n*10+i)
			t0 := time.Now()
			res, err := x.Build(ctx, vold.IndexReq{Org: org, VolumeID: vol, CommitID: id, Base: ref1, Image: cmView{fi}, Dirty: ext,
				Helper: helper, NoUpload: true, Files: true})
			if err != nil {
				t.Fatal(err)
			}
			ds = append(ds, time.Since(t0))
			changed, files = res.ChangedPaths, len(res.Files)
		}
		fi.Close()
		sort.Slice(ds, func(i, j int) bool { return ds[i] < ds[j] })
		t.Logf("new files=%-6d dirty blocks=%-5d (%d MiB)  changed paths=%d files=%d  inline delta index: min %s  median %s  max %s",
			n, len(blk), len(blk), changed, files, ds[0].Round(time.Millisecond), ds[len(ds)/2].Round(time.Millisecond), ds[len(ds)-1].Round(time.Millisecond))
		os.Remove(img)
	}
}
