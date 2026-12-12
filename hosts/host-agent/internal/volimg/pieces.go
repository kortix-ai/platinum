package volimg

import (
	"context"
	"errors"
	"fmt"
	"sort"
)

// FilePieces: a file of a format 2 commit as the format 2 pieces that hold
// its bytes, for moving the file to a shared volume without storing it
// again (the shared volumes' adopt: hosts/sharedfs/internal/metad/adopt.go).
// Bytes [Off, Off+Len) of the file are bytes [RefOff, RefOff+Len) of piece
// Refs[Ref]; bytes no span covers are zero. Spans are in file order.
type FilePieces struct {
	Size  int64
	Refs  []ChunkRef
	Spans []PieceSpan
}

type PieceSpan struct {
	Off    uint64
	Len    uint32
	Ref    int
	RefOff uint32
}

// ErrWholeBlock: a block of the file is stored whole (format 1), not as
// pieces: the file cannot be named by pieces alone.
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
	out := &FilePieces{Size: int64(e.Size)}
	idx := map[SHA]int{}
	recipes := map[SHA]*Recipe{}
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
			if rec == nil {
				r, err := st.GetRecipe(ctx, org, bsha.String())
				if errors.Is(err, ErrNotFound) {
					return nil, fmt.Errorf("%s at %d: %w", path, fileAt, ErrWholeBlock)
				}
				if err != nil {
					return nil, err
				}
				rec, recipes[bsha] = r, r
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
