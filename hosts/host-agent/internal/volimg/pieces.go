package volimg

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"sync"
)

// FilePieces: a file of a format 2 commit as the format 2 pieces that hold
// its bytes, for moving the file to a shared volume without storing it
// again (the shared volumes' adopt: hosts/sharedfs/internal/metad/adopt.go).
// Bytes [Off, Off+Len) of the file are bytes [RefOff, RefOff+Len) of piece
// Refs[Ref]. Ref -1 denotes an aligned whole block named by Blocks.
// Older readers reject the negative index instead of treating it as a hole.
// Bytes no span covers are zero. Spans are in file order.
type FilePieces struct {
	Size  int64
	Refs  []ChunkRef
	Spans []PieceSpan
	// For Ref -1, Blocks names the source, including a short tail.
	// Otherwise Blocks has one entry per 1 MiB chunk of the file (chunk k is file
	// bytes [k MiB, (k+1) MiB)): the sha of the image block whose bytes the
	// chunk is, when one extent maps the whole chunk onto one whole image
	// block, else the zero sha. A shared volume names a full chunk by the
	// sha256 of its bytes, as an image block is named, so such a chunk's
	// name is known without reading it (metad adopt.go).
	Blocks []SHA
}

type PieceSpan struct {
	Off    uint64
	Len    uint32
	Ref    int
	RefOff uint32
}

// ErrWholeBlock: bytes from a whole block do not cover an aligned file chunk.
var ErrWholeBlock = errors.New("volimg: a block of the file is stored whole, not as format 2 pieces")

// LoadFilePieces maps file path of the commit (image map m, index x) to its
// pieces: its extents to image blocks, each block to its recipe's spans.
func LoadFilePieces(ctx context.Context, st ChunkStore, org string, m *ImageMap, x *Index, guard *Ext4Guard, path string) (*FilePieces, error) {
	e, ok, err := x.Lookup(ctx, path)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, fmt.Errorf("volimg: %s: no such file", path)
	}
	if e.Type != TypeFile {
		return nil, fmt.Errorf("volimg: %s is not a file", path)
	}
	// The extents answer for the file's bytes only where the ext4 guard says
	// they may: a file kept inside its inode, or encrypted, is refused here.
	if err := guard.Content(e); err != nil {
		return nil, fmt.Errorf("volimg: %s: %w", path, err)
	}
	out := &FilePieces{Size: int64(e.Size), Blocks: make([]SHA, (e.Size+BlockSize-1)/BlockSize)}
	idx := map[SHA]int{}
	recipes, err := fileRecipes(ctx, st, org, m, e)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", path, err)
	}
	for _, ex := range e.Extents {
		for done := uint64(0); done < ex.Len; {
			img := ex.ImageOff + done
			bi := int64(img / BlockSize)
			lo := uint32(img % BlockSize) // the extent's part of the block: [lo, hi)
			n := min(ex.Len-done, uint64(BlockSize)-uint64(lo))
			hi := lo + uint32(n)
			fileAt := ex.FileOff + done // file offset of block byte lo
			done += n
			bsha, ok := m.BlockSHA(bi)
			if !ok {
				continue // a hole reads as zeros
			}
			rec := recipes[bsha]
			if lo == 0 && n == BlockSize && fileAt%BlockSize == 0 && fileAt+BlockSize <= e.Size {
				out.Blocks[fileAt/BlockSize] = bsha
			}
			if rec == nil {
				// API uploads can store whole blocks even on format 2. Never
				// expose padding or a neighbouring file through a partial extent.
				if lo != 0 || fileAt%BlockSize != 0 || fileAt >= e.Size || n < min(uint64(BlockSize), e.Size-fileAt) {
					return nil, fmt.Errorf("%s: %w", path, ErrWholeBlock)
				}
				// A partial last chunk names its source block only. The
				// receiver must cut and hash that prefix before publication.
				out.Blocks[fileAt/BlockSize] = bsha
				out.Spans = append(out.Spans, PieceSpan{Off: fileAt, Len: uint32(min(n, e.Size-fileAt)), Ref: -1})
				continue
			}
			for _, sp := range rec.Spans {
				a, b := max(sp.Off, lo), min(sp.Off+sp.Len, hi)
				if a >= b {
					continue
				}
				ref := rec.Chunks[sp.Chunk]
				ri, ok := idx[ref.Sha]
				if !ok {
					ri = len(out.Refs)
					idx[ref.Sha] = ri
					out.Refs = append(out.Refs, ref)
				}
				off := fileAt + uint64(a-lo)
				if off >= e.Size {
					continue
				}
				ln := min(uint64(b-a), e.Size-off)
				out.Spans = append(out.Spans, PieceSpan{Off: off, Len: uint32(ln), Ref: ri, RefOff: sp.ChunkOff + (a - sp.Off)})
			}
		}
	}
	sort.Slice(out.Spans, func(i, j int) bool { return out.Spans[i].Off < out.Spans[j].Off })
	return out, nil
}

// recipesWidth: recipe reads in flight for one file (a GET each when not
// cached; a 10 GiB file names 10240 blocks).
const recipesWidth = 32

// fileRecipes reads the recipe of every stored image block e's extents name,
// recipesWidth at a time. A nil recipe denotes a whole block.
func fileRecipes(ctx context.Context, st ChunkStore, org string, m *ImageMap, e *Entry) (map[SHA]*Recipe, error) {
	var want []SHA
	seen := map[SHA]bool{}
	for _, ex := range e.Extents {
		if ex.Len == 0 {
			continue
		}
		for bi := int64(ex.ImageOff / BlockSize); bi <= int64((ex.ImageOff+ex.Len-1)/BlockSize); bi++ {
			if b, ok := m.BlockSHA(bi); ok && !seen[b] {
				seen[b] = true
				want = append(want, b)
			}
		}
	}
	out := make(map[SHA]*Recipe, len(want))
	var mu sync.Mutex
	var first error
	var wg sync.WaitGroup
	sem := make(chan struct{}, recipesWidth)
	for _, b := range want {
		mu.Lock()
		stop := first != nil
		mu.Unlock()
		if stop {
			break
		}
		sem <- struct{}{}
		wg.Add(1)
		go func() {
			defer func() { <-sem; wg.Done() }()
			r, err := st.GetRecipe(ctx, org, b.String())
			if errors.Is(err, ErrNotFound) {
				r, err = nil, nil
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				if first == nil {
					first = err
				}
				return
			}
			out[b] = r
		}()
	}
	wg.Wait()
	if first != nil {
		return nil, first
	}
	return out, nil
}
