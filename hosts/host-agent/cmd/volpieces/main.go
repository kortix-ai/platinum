// volpieces prints, for files of a format 2 block volume commit, the format
// 2 pieces that hold their bytes, as the shared volumes' adopt call takes
// them (POST /v1/volumes/{vol}/adopt, hosts/sharedfs/internal/fileapi):
// one JSON object per file, {"path", "size", "refs", "spans", "blocks"}. It only
// reads (the commit's image map, index pages and block recipes).
//
//	volpieces -org O -volume V -commit C -image-sha S -index-sha S [-size N] PATH...
//	volpieces ... -all          every file of the commit
//
// S3 comes from PT_S3_* (as on a host).
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

type ref struct {
	Sha      string `json:"sha"`
	Pack     string `json:"pack"`
	Off      uint64 `json:"off"`
	Stored   uint32 `json:"stored"`
	FrameRaw uint32 `json:"frame_raw"`
	At       uint32 `json:"at"`
	Raw      uint32 `json:"raw"`
}

type span struct {
	Off    uint64 `json:"off"`
	Len    uint32 `json:"len"`
	Ref    int    `json:"ref"`
	RefOff uint32 `json:"ref_off"`
}

type file struct {
	Path  string `json:"path"`
	Size  int64  `json:"size"`
	Mode  uint32 `json:"mode"`
	Mtime int64  `json:"mtime_ms"`
	Refs  []ref  `json:"refs"`
	Spans []span `json:"spans"`
	// per 1 MiB chunk, the image block it is ("" when none): adopt names
	// such a chunk without reading it
	Blocks []string `json:"blocks"`
}

func main() {
	org := flag.String("org", "", "org id")
	vol := flag.String("volume", "", "volume id")
	commit := flag.String("commit", "", "commit id")
	imageSha := flag.String("image-sha", "", "the commit's image.json sha")
	indexSha := flag.String("index-sha", "", "the commit's index.bin sha")
	all := flag.Bool("all", false, "every file of the commit")
	blocks := flag.Bool("blocks", false, "print the commit's block shas and the packs their recipes name (\"block <sha>\", \"pack <sha>\"), not files")
	flag.Parse()
	if *org == "" || *vol == "" || *commit == "" || (!*all && !*blocks && flag.NArg() == 0) {
		flag.Usage()
		os.Exit(2)
	}
	c3, err := s3.New(s3.FromEnv())
	if err != nil {
		log.Fatal(err)
	}
	root := "vol"
	if p := c3.KeyPrefix(); p != "" {
		root = p + "/vol"
	}
	st := volimg.NewS3Store(volimg.S3Config{Client: c3.Mc(), Bucket: c3.Bucket(), Root: root, Parallelism: 16})
	ctx := context.Background()
	cref := volimg.CommitRef{CommitID: *commit, ImageSha: *imageSha, IndexSha: *indexSha}
	m, err := volimg.LoadImage(ctx, st, *org, *vol, cref)
	if err != nil {
		log.Fatalf("image: %v", err)
	}
	if *blocks {
		seen := map[volimg.SHA]bool{}
		for i := int64(0); i < m.NumBlocks(); i++ {
			b, ok := m.BlockSHA(i)
			if !ok || seen[b] {
				continue
			}
			seen[b] = true
			fmt.Println("block", b)
			rec, err := st.GetRecipe(ctx, *org, b.String())
			if err != nil {
				continue // stored whole
			}
			for _, p := range rec.Packs() {
				fmt.Println("pack", p)
			}
		}
		return
	}
	x, err := volimg.LoadIndex(ctx, st, *org, *vol, cref)
	if err != nil {
		log.Fatalf("index: %v", err)
	}
	paths := flag.Args()
	if *all {
		if err := x.Walk(ctx, "", func(e *volimg.Entry) bool {
			if e.Type == volimg.TypeFile {
				paths = append(paths, e.Path)
			}
			return true
		}); err != nil {
			log.Fatalf("walk: %v", err)
		}
	}
	guard, err := volimg.ImageGuard(ctx, st, *org, m)
	if err != nil {
		log.Fatalf("ext4 guard: %v", err)
	}
	enc := json.NewEncoder(os.Stdout)
	for _, p := range paths {
		fp, err := volimg.LoadFilePieces(ctx, st, *org, m, x, guard, p)
		if err != nil {
			log.Fatalf("%s: %v", p, err)
		}
		e, _, _ := x.Lookup(ctx, p)
		f := file{Path: p, Size: fp.Size, Mode: e.Mode & 0o7777, Mtime: e.MtimeNs / 1e6}
		for _, r := range fp.Refs {
			f.Refs = append(f.Refs, ref{r.Sha.String(), r.Pack.String(), r.Off, r.Stored, r.FrameRaw, r.At, r.Raw})
		}
		for _, s := range fp.Spans {
			f.Spans = append(f.Spans, span{s.Off, s.Len, s.Ref, s.RefOff})
		}
		for _, b := range fp.Blocks {
			if b.IsZero() {
				f.Blocks = append(f.Blocks, "")
			} else {
				f.Blocks = append(f.Blocks, b.String())
			}
		}
		if err := enc.Encode(f); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}
