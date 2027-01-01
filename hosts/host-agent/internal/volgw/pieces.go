package volgw

import (
	"context"
	"errors"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// GET /v1/vol-gw/pieces?org&volume&commit...&path: a file of a format 2
// commit as the format 2 pieces that hold its bytes (volimg.LoadFilePieces),
// in the body the shared volumes' adopt takes (hosts/sharedfs/internal/
// fileapi format2.go, metad adopt.go): {"size", "refs", "spans", "blocks"}.
// The control plane moves a drive onto a shared volume with it
// (apps/api/src/vol/driveToShared.ts): the shared volume names the pieces
// already in the org store and no file byte is written again. Reads only
// the commit's index, image map and the recipes of the file's blocks.
//
// 409 not_pieces: a whole block is misaligned with the file, so the
// file has no pieces to name; the caller copies its bytes instead. 413
// too_many_pieces: past maxPieceRefs or maxPieceSpans (a body the adopt
// would refuse or a control plane should not hold); the bytes again.

// PieceRef is one piece (volimg.ChunkRef), hex shas: metad AdoptRef.
type PieceRef struct {
	Sha      string `json:"sha"`
	Pack     string `json:"pack"`
	Off      uint64 `json:"off"`
	Stored   uint32 `json:"stored"`
	FrameRaw uint32 `json:"frame_raw"`
	At       uint32 `json:"at"`
	Raw      uint32 `json:"raw"`
}

// PieceSpan: file bytes [Off, Off+Len) are bytes [RefOff, RefOff+Len) of
// Refs[Ref]. Ref -1 names an aligned source in Blocks (metad AdoptSpan).
type PieceSpan struct {
	Off    uint64 `json:"off"`
	Len    uint32 `json:"len"`
	Ref    int    `json:"ref"`
	RefOff uint32 `json:"ref_off"`
}

// PiecesResult is the adopt body. Blocks: per 1 MiB chunk of the file, the
// sha of the image block that chunk is ("" when none): metad names such a
// chunk without assembling it.
type PiecesResult struct {
	Size   int64       `json:"size"`
	Refs   []PieceRef  `json:"refs"`
	Spans  []PieceSpan `json:"spans"`
	Blocks []string    `json:"blocks"`
}

// About 4 GiB of file at the pieces' 32 KiB average, a body of some 50 MB.
const (
	maxPieceRefs  = 1 << 17
	maxPieceSpans = 1 << 18
)

// Pieces maps file p of commit ref to its format 2 pieces.
func (g *Gateway) Pieces(ctx context.Context, org, vol string, ref volimg.CommitRef, p string) (*PiecesResult, error) {
	cs, ok := g.cfg.Store.(volimg.ChunkStore)
	if !ok {
		return nil, apiErr(409, "not_pieces", "this gateway's store keeps no format 2 pieces", nil)
	}
	if _, err := g.Lookup(ctx, org, vol, ref, p); err != nil { // 404 / not a file, as a read answers
		return nil, err
	}
	idx, err := g.index(ctx, org, vol, ref)
	if err != nil {
		return nil, err
	}
	img, err := volimg.LoadImage(ctx, g.cfg.Store, org, vol, ref)
	if err != nil {
		return nil, err
	}
	guard, err := volimg.ImageGuard(ctx, g.cfg.Store, org, img)
	if err != nil {
		return nil, err
	}
	fp, err := volimg.LoadFilePieces(ctx, cs, org, img, idx, guard, p)
	if err != nil {
		if volimg.Refused(err) {
			return nil, ext4Refused(err, map[string]any{"path": "/" + p})
		}
		if errors.Is(err, volimg.ErrWholeBlock) {
			return nil, apiErr(409, "not_pieces", "a whole block is not aligned with a file chunk", map[string]any{"path": "/" + p})
		}
		return nil, err
	}
	if len(fp.Refs) > maxPieceRefs || len(fp.Spans) > maxPieceSpans {
		return nil, apiErr(413, "too_many_pieces", "the file has too many pieces to name in one call", map[string]any{"path": "/" + p, "refs": len(fp.Refs), "spans": len(fp.Spans)})
	}
	out := &PiecesResult{Size: fp.Size, Refs: make([]PieceRef, len(fp.Refs)), Spans: make([]PieceSpan, len(fp.Spans)), Blocks: make([]string, len(fp.Blocks))}
	for i, r := range fp.Refs {
		out.Refs[i] = PieceRef{Sha: r.Sha.String(), Pack: r.Pack.String(), Off: r.Off, Stored: r.Stored, FrameRaw: r.FrameRaw, At: r.At, Raw: r.Raw}
	}
	for i, s := range fp.Spans {
		out.Spans[i] = PieceSpan{Off: s.Off, Len: s.Len, Ref: s.Ref, RefOff: s.RefOff}
	}
	for i, b := range fp.Blocks {
		if !b.IsZero() {
			out.Blocks[i] = b.String()
		}
	}
	return out, nil
}
