package volimg

import (
	"context"
	"errors"
	"fmt"
	"sort"
)

// ImageMap is a loaded image: the descriptor plus every map segment, so that
// Block never blocks on S3. A 100 GiB image is 25 segments (3.2 MB).
type ImageMap struct {
	Desc ImageDesc
	segs [][]SHA // nil for an all-hole segment
}

// Segment is a rewritten map segment that must be uploaded before image.json.
type Segment struct {
	Index int
	Raw   []byte
	Sha   string // "" for an all-hole segment
}

// NumBlocks is the image size in 1 MiB blocks.
func (m *ImageMap) NumBlocks() int64 { return m.Desc.SizeBytes / BlockSize }

// Block returns the sha of image block i, or hole=true.
func (m *ImageMap) Block(i int64) (sha string, hole bool) {
	s, ok := m.BlockSHA(i)
	if !ok {
		return "", true
	}
	return s.String(), false
}

// BlockSHA is Block without the hex encoding.
func (m *ImageMap) BlockSHA(i int64) (SHA, bool) {
	if i < 0 || i >= m.NumBlocks() {
		return SHA{}, false
	}
	seg := m.segs[i/SegmentBlocks]
	if seg == nil {
		return SHA{}, false
	}
	j := int(i % SegmentBlocks)
	if j >= len(seg) || seg[j].IsZero() {
		return SHA{}, false
	}
	return seg[j], true
}

// NewEmptyMap builds an all-hole map of sizeBytes (a multiple of 1 MiB).
func NewEmptyMap(sizeBytes int64, fs FSInfo) *ImageMap {
	n := (sizeBytes/BlockSize + SegmentBlocks - 1) / SegmentBlocks
	return &ImageMap{Desc: ImageDesc{SizeBytes: sizeBytes, Segments: make([]string, n), FS: fs}, segs: make([][]SHA, n)}
}

func segLen(sizeBytes int64, i int) int {
	nb := sizeBytes / BlockSize
	rem := nb - int64(i)*SegmentBlocks
	if rem > SegmentBlocks {
		return SegmentBlocks
	}
	return int(rem)
}

// With returns a copy of the map with the given blocks replaced ("" is a
// hole) and the rewritten segments to upload. Untouched segments are shared.
func (m *ImageMap) With(dirty map[int64]string) (*ImageMap, []Segment) {
	out := &ImageMap{Desc: m.Desc, segs: append([][]SHA(nil), m.segs...)}
	out.Desc.Segments = append([]string(nil), m.Desc.Segments...)
	touched := map[int]bool{}
	for i, s := range dirty {
		if i < 0 || i >= m.NumBlocks() {
			continue
		}
		si := int(i / SegmentBlocks)
		if !touched[si] {
			touched[si] = true
			n := segLen(m.Desc.SizeBytes, si)
			cp := make([]SHA, n)
			if out.segs[si] != nil {
				copy(cp, out.segs[si])
			}
			out.segs[si] = cp
		}
		var v SHA
		if s != "" {
			v, _ = ParseSHA(s)
		}
		out.segs[si][i%SegmentBlocks] = v
	}
	var segs []Segment
	idx := make([]int, 0, len(touched))
	for si := range touched {
		idx = append(idx, si)
	}
	sort.Ints(idx)
	for _, si := range idx {
		allHole := true
		for _, v := range out.segs[si] {
			if !v.IsZero() {
				allHole = false
				break
			}
		}
		if allHole {
			out.segs[si] = nil
			out.Desc.Segments[si] = ""
			segs = append(segs, Segment{Index: si})
			continue
		}
		raw := EncodeSegment(out.segs[si])
		sha := Sum(raw).String()
		out.Desc.Segments[si] = sha
		segs = append(segs, Segment{Index: si, Raw: raw, Sha: sha})
	}
	out.recount()
	return out, segs
}

func (m *ImageMap) recount() {
	var n int64
	for _, seg := range m.segs {
		for _, v := range seg {
			if !v.IsZero() {
				n++
			}
		}
	}
	m.Desc.NonZeroBlocks = n
}

// Resize grows the map to sizeBytes (new space is holes). It never shrinks.
func (m *ImageMap) Resize(sizeBytes int64) *ImageMap {
	if sizeBytes <= m.Desc.SizeBytes {
		return m
	}
	n := int((sizeBytes/BlockSize + SegmentBlocks - 1) / SegmentBlocks)
	out := &ImageMap{Desc: m.Desc, segs: make([][]SHA, n)}
	out.Desc.SizeBytes = sizeBytes
	out.Desc.Segments = make([]string, n)
	copy(out.segs, m.segs)
	copy(out.Desc.Segments, m.Desc.Segments)
	// The old last segment may be short; re-encode it at the new length.
	if last := len(m.segs) - 1; last >= 0 && m.segs[last] != nil && len(m.segs[last]) < segLen(sizeBytes, last) {
		cp := make([]SHA, segLen(sizeBytes, last))
		copy(cp, m.segs[last])
		out.segs[last] = cp
		out.Desc.Segments[last] = Sum(EncodeSegment(cp)).String()
	}
	return out
}

// Encode renders image.json and its sha.
func (m *ImageMap) Encode() ([]byte, string) {
	raw := m.Desc.Marshal()
	return raw, Sum(raw).String()
}

// Segments returns every non-hole segment in upload form (used when an image
// is re-published in a new location, e.g. a derived image).
func (m *ImageMap) AllSegments() []Segment {
	var out []Segment
	for i, seg := range m.segs {
		if seg != nil {
			raw := EncodeSegment(seg)
			out = append(out, Segment{Index: i, Raw: raw, Sha: m.Desc.Segments[i]})
		}
	}
	return out
}

// imageCacheKiB bounds the loaded maps kept, by the segments they hold: a
// map holds 128 KiB a non-hole 4 GiB segment, so a bound by count held
// anything from KB to (256 maps of 40 TiB) hundreds of GB.
const imageCacheKiB = 1 << 20

// imageCache keeps loaded maps by image sha; images are immutable.
var imageCache = newWeightedLRU[*ImageMap](imageCacheKiB, func(m *ImageMap) int {
	n := 0
	for _, s := range m.segs {
		n += 32 * len(s)
	}
	return (n + 1023) >> 10
})

// orgCacheKey namespaces process-wide decoded metadata caches by org so a
// caller scoped to orgA cannot read orgB's cached image/index metadata by SHA.
func orgCacheKey(org, sha string) string {
	return org + "\x00" + sha
}

// LoadImage loads image.json from dir (see RefDir) and all its segments in
// parallel. When wantSha is non-empty the file must hash to it.
func LoadImageAt(ctx context.Context, st BlockStore, org, dir, wantSha string) (*ImageMap, error) {
	if wantSha != "" {
		if m, ok := imageCache.get(orgCacheKey(org, wantSha)); ok {
			return m, nil
		}
	}
	raw, err := GetFileSha(ctx, st, dir+"/image.json", "image", org, wantSha)
	if err != nil {
		return nil, fmt.Errorf("volimg: load %s/image.json: %w", dir, err)
	}
	sha := Sum(raw).String()
	if wantSha != "" && sha != wantSha {
		return nil, fmt.Errorf("volimg: %s/image.json sha mismatch", dir)
	}
	desc, err := ParseImageDesc(raw)
	if err != nil {
		return nil, err
	}
	m := &ImageMap{Desc: desc, segs: make([][]SHA, len(desc.Segments))}
	g, gctx := newGroup(ctx, 32)
	for i, s := range desc.Segments {
		if s == "" {
			continue
		}
		g.Go(func() error {
			b, err := st.GetMeta(gctx, KindMaps, org, s)
			if err != nil {
				return fmt.Errorf("volimg: map segment %d: %w", i, err)
			}
			seg, err := DecodeSegment(b)
			if err != nil {
				return err
			}
			if len(seg) != segLen(desc.SizeBytes, i) {
				return errors.New("volimg: map segment length mismatch")
			}
			m.segs[i] = seg
			return nil
		})
	}
	if err := g.Wait(); err != nil {
		return nil, err
	}
	rememberImage(org, sha, m)
	return m, nil
}

// rememberImage caches a map under (org, image sha), so the next mutation on a
// head this host just published loads nothing from S3 without crossing tenants.
func rememberImage(org, sha string, m *ImageMap) {
	imageCache.put(orgCacheKey(org, sha), m)
}

// LoadImage loads the image a CommitRef names.
func LoadImage(ctx context.Context, st BlockStore, org, volumeID string, ref CommitRef) (*ImageMap, error) {
	return LoadImageAt(WithVolume(ctx, volumeID), st, org, RefDir(org, volumeID, ref), ref.ImageSha)
}

// SaveImage uploads the rewritten segments and then image.json into dir.
// It returns the image sha.
func SaveImage(ctx context.Context, st BlockStore, org, dir string, m *ImageMap, segs []Segment) (string, error) {
	g, gctx := newGroup(ctx, 16)
	for _, s := range segs {
		if s.Raw == nil {
			continue
		}
		g.Go(func() error {
			_, _, err := st.PutMeta(gctx, KindMaps, org, s.Raw)
			return err
		})
	}
	if err := g.Wait(); err != nil {
		return "", err
	}
	raw, sha := m.Encode()
	if err := st.PutFile(ctx, dir+"/image.json", raw); err != nil {
		return "", err
	}
	rememberImage(org, sha, m)
	return sha, nil
}
