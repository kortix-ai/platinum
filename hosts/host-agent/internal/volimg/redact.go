package volimg

// Redaction (volume.gateway.redact): the bytes a set of commits wrote,
// found again by content in every other commit of the volume and zeroed
// where they are residue.
//
// A redacted commit's content is measured in 4 KiB filesystem units, none
// all zeros (RedactedUnits):
//
//   - the data units of each regular file the commit added or changed against
//     its base (Diff), except a unit the base serves in one of its own files
//     at the same offset with the same bytes (an append keeps the old part, a
//     rename keeps every unit). A unit the base holds there as residue or in
//     its journal counts: writing the same bytes again over a removed copy is
//     writing them.
//   - the units of the commit's journal that an intact transaction (its
//     descriptor tags and its commit block) logged for a block of one of the
//     commit's regular files, or of a base file the commit freed, and whose
//     bytes differ from the base's at the same offset. A guest that mounts
//     with data=journal logs file data there, a write it overwrote before
//     the commit included. Logged metadata (inode tables, bitmaps,
//     directories) is not content and is never counted.
//
// The run then drops every unit whose bytes the base serves in a file at any
// offset (a copy of a file the base has is not new): what is left is the
// content. File bytes are never inside an inode or an xattr: pt-volfs mkfs
// makes every volume without inline_data (ext4features.go), and a commit that
// carries it is refused.
//
// A holder is any other commit with a unit, at any offset, whose bytes hash
// to a unit of that content: a copy, a move or a merge lays the same bytes
// at other offsets, and a removed copy leaves them there as residue. Every
// stored 1 MiB block of every holder is read and its 4 KiB units hashed;
// a block is read once per run however many holders share it (the block sha
// names its bytes). Each unit a holder holds is one of
//
//   - live: a regular file of the holder owns it (its path), the holder's
//     journal owns it and the journal is not clean, or the bitmap counts it
//     in use and no file of the index owns it (metadata, an open unlinked
//     file). Live content is never changed: the caller is told.
//   - journal: a unit of a clean journal's log (the journal superblock says
//     the log is empty: s_start 0). No transaction is read from it again. A
//     guest that mounts with data=journal logs file data there.
//   - residue: a unit the block bitmap counts free. The files API frees an
//     overwritten or removed file's units without zeroing them (pt-volfs has
//     no discard), so a later commit keeps the old bytes there.
//
// The scrub zeroes the journal and residue units only, so every file of a
// scrubbed holder reads byte for byte as before.
//
// The match is by whole aligned 4 KiB units. A copy that shifts the bytes
// inside a unit (a partial copy at another file offset) or transforms them
// (compressed, encrypted, re-encoded) is not found; a unit of common bytes
// that another file also holds makes that file a live holder.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sort"
)

// RedactUnit is one 4 KiB unit of redacted content: its image offset, the
// sha256 of its bytes, and the 1 MiB block sha it was read from.
type RedactUnit struct {
	Off   int64
	Hash  SHA
	Block SHA
}

// RedactLive is content a holder still serves: a file's path, or the owner
// that is not a file ("journal": a journal that is not clean; "metadata":
// in use by the bitmap, owned by no file of the index).
type RedactLive struct {
	Path  string `json:"path,omitempty"`
	Owner string `json:"owner"`
	Units int    `json:"units"`
}

// RedactHold is what one holder holds of the redacted content.
type RedactHold struct {
	CommitID string
	Live     []RedactLive
	// Residue and Journal are the unit offsets the scrub zeroes.
	Residue []int64
	Journal []int64
}

// Holds reports whether the holder holds any redacted unit.
func (h RedactHold) Holds() bool { return len(h.Live)+len(h.Residue)+len(h.Journal) > 0 }

// ErrRedactBase is a redacted commit whose base has another image size, so
// offsets do not compare.
var ErrRedactBase = errors.New("volimg: the base of a redacted commit has another image size")

const jbd2Magic = 0xC03B3998

// unitRanges is a sorted set of [lo, hi) image ranges, lo aligned down to a
// 4 KiB unit: the units the regular files of an index cover.
type unitRanges [][2]int64

func fileRanges(ctx context.Context, idx *Index) (unitRanges, error) {
	var out unitRanges
	err := idx.Walk(ctx, "", func(e *Entry) bool {
		if e.Type != TypeFile {
			return true
		}
		for _, x := range e.Extents {
			if x.Len > 0 {
				out = append(out, [2]int64{int64(x.ImageOff) &^ (FSBlockSize - 1), int64(x.ImageOff + x.Len)})
			}
		}
		return true
	})
	sort.Slice(out, func(a, b int) bool { return out[a][0] < out[b][0] })
	merged := out[:0]
	for _, x := range out {
		if n := len(merged); n > 0 && x[0] <= merged[n-1][1] {
			merged[n-1][1] = max(merged[n-1][1], x[1])
			continue
		}
		merged = append(merged, x)
	}
	return merged, err
}

// covers reports whether a file covers the unit at off.
func (rs unitRanges) covers(off int64) bool {
	k := sort.Search(len(rs), func(i int) bool { return rs[i][1] > off })
	return k < len(rs) && rs[k][0] <= off
}

// RedactedUnits returns the units commit r wrote against base (see the top of
// this file), and the paths of the files it added or changed (sorted).
func RedactedUnits(ctx context.Context, st BlockStore, org, vol string, r, base CommitRef) ([]RedactUnit, []string, error) {
	rImg, err := LoadImage(ctx, st, org, vol, r)
	if err != nil {
		return nil, nil, err
	}
	bImg, err := LoadImage(ctx, st, org, vol, base)
	if err != nil {
		return nil, nil, err
	}
	if rImg.Desc.SizeBytes < bImg.Desc.SizeBytes {
		return nil, nil, ErrRedactBase
	}
	rl := NewLayered(ctx, st, org, rImg, 64<<20)
	bl := NewLayered(ctx, st, org, bImg, 64<<20)
	sb := make([]byte, 1024)
	if _, err := rl.ReadAt(sb, 1024); err != nil {
		return nil, nil, err
	}
	for _, f := range Ext4Unsupported(sb) {
		if f == "inline_data" {
			return nil, nil, fmt.Errorf("%w: inline_data: a small file's bytes are kept inside its inode, which the redaction does not read", ErrUnsupportedExt4)
		}
	}
	rIdx, err := LoadIndex(ctx, st, org, vol, r)
	if err != nil {
		return nil, nil, err
	}
	bIdx, err := LoadIndex(ctx, st, org, vol, base)
	if err != nil {
		return nil, nil, err
	}
	changes, err := Diff(ctx, bIdx, rIdx)
	if err != nil {
		return nil, nil, err
	}
	rFiles, err := fileRanges(ctx, rIdx)
	if err != nil {
		return nil, nil, err
	}
	bFiles, err := fileRanges(ctx, bIdx)
	if err != nil {
		return nil, nil, err
	}
	units := map[int64]RedactUnit{}
	rbuf, bbuf := make([]byte, FSBlockSize), make([]byte, FSBlockSize)
	// add counts the unit at off unless the base has the same bytes there:
	// in one of its files for a file unit (residue the base left there is
	// written again), anywhere for a journal unit (a transaction the base's
	// journal already logged).
	add := func(off int64, journal bool) error {
		if _, ok := units[off]; ok || off < 0 || off+FSBlockSize > rImg.Desc.SizeBytes {
			return nil
		}
		i := off / BlockSize
		rs, ok := rImg.BlockSHA(i)
		if !ok {
			return nil // a hole reads as zeros
		}
		same := off+FSBlockSize <= bImg.Desc.SizeBytes && (journal || bFiles.covers(off))
		bs, bok := bImg.BlockSHA(i)
		if same && bok && bs == rs {
			return nil
		}
		if _, err := rl.ReadAt(rbuf, off); err != nil {
			return err
		}
		if IsZero(rbuf) {
			return nil
		}
		if same && bok {
			if _, err := bl.ReadAt(bbuf, off); err != nil {
				return err
			}
			if bytes.Equal(rbuf, bbuf) {
				return nil
			}
		}
		units[off] = RedactUnit{Off: off, Hash: Sum(rbuf), Block: rs}
		return nil
	}
	var paths []string
	for _, ch := range changes {
		if ch.M == nil || ch.M.Type != TypeFile {
			continue
		}
		paths = append(paths, ch.Path)
		for _, x := range ch.M.Extents {
			for off := int64(x.ImageOff) &^ (FSBlockSize - 1); off < int64(x.ImageOff+x.Len); off += FSBlockSize {
				if err := add(off, false); err != nil {
					return nil, nil, err
				}
			}
		}
	}
	// File data the commit's journal logged: a block of one of its files, or
	// of a base file it freed (a file written and removed by the guest).
	j, err := readJournal(rl)
	if err != nil {
		return nil, nil, err
	}
	bm := newBlockMap(rl, FSBlockSize)
	logged, err := j.loggedFileData(rl, func(blk uint64) bool {
		off := int64(blk) * FSBlockSize
		return rFiles.covers(off) || (bFiles.covers(off) && !bm.used(blk))
	})
	if err != nil {
		return nil, nil, err
	}
	for _, off := range logged {
		if err := add(off, true); err != nil {
			return nil, nil, err
		}
	}
	out := make([]RedactUnit, 0, len(units))
	for _, u := range units {
		out = append(out, u)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Off < out[b].Off })
	sort.Strings(paths)
	return out, paths, nil
}

// RedactScan matches redacted content by its bytes in whole images.
type RedactScan struct {
	st       BlockStore
	org, vol string
	cand     map[SHA]bool
	// cache: the units of a 1 MiB block (by its sha) that hash to a
	// candidate. A block is read and hashed once per scan.
	cache map[SHA][]unitHit
	// Scanned is the bytes read and hashed.
	Scanned int64
}

type unitHit struct {
	k uint16 // unit index inside the block
	h SHA
}

// NewRedactScan matches the units of every redacted commit (RedactedUnits).
func NewRedactScan(st BlockStore, org, vol string, units []RedactUnit) *RedactScan {
	s := &RedactScan{st: st, org: org, vol: vol, cand: map[SHA]bool{}, cache: map[SHA][]unitHit{}}
	for _, u := range units {
		s.cand[u.Hash] = true
	}
	return s
}

// ScanBytes is what a scan of refs reads at most: their distinct stored
// blocks. The caller refuses a run past its cap before any block is read.
func ScanBytes(ctx context.Context, st BlockStore, org, vol string, refs []CommitRef) (int64, error) {
	seen := map[SHA]bool{}
	for _, r := range refs {
		img, err := LoadImage(ctx, st, org, vol, r)
		if err != nil {
			return 0, err
		}
		for i := int64(0); i < img.NumBlocks(); i++ {
			if sha, ok := img.BlockSHA(i); ok {
				seen[sha] = true
			}
		}
	}
	return int64(len(seen)) * BlockSize, nil
}

// hits returns every unit of ref's image whose bytes hash to a candidate, in
// offset order.
func (s *RedactScan) hits(ctx context.Context, ref CommitRef) (*Layered, []RedactUnit, error) {
	img, err := LoadImage(ctx, s.st, s.org, s.vol, ref)
	if err != nil {
		return nil, nil, err
	}
	l := NewLayered(ctx, s.st, s.org, img, 64<<20)
	var buf []byte
	var out []RedactUnit
	for i := int64(0); i < img.NumBlocks(); i++ {
		sha, ok := img.BlockSHA(i)
		if !ok {
			continue // a hole reads as zeros
		}
		hs, seen := s.cache[sha]
		if !seen {
			if buf == nil {
				buf = make([]byte, BlockSize)
			}
			if _, err := l.ReadAt(buf, i*BlockSize); err != nil {
				return nil, nil, err
			}
			s.Scanned += BlockSize
			for k := 0; k < BlockSize/FSBlockSize; k++ {
				u := buf[k*FSBlockSize : (k+1)*FSBlockSize]
				if IsZero(u) {
					continue
				}
				if h := Sum(u); s.cand[h] {
					hs = append(hs, unitHit{k: uint16(k), h: h})
				}
			}
			s.cache[sha] = hs
		}
		for _, x := range hs {
			out = append(out, RedactUnit{Off: i*BlockSize + int64(x.k)*FSBlockSize, Hash: x.h, Block: sha})
		}
	}
	return l, out, nil
}

// fileOwners names, for each unit (offset order), the regular file of ref's
// index whose extents cover it, or "".
func fileOwners(ctx context.Context, st BlockStore, org, vol string, ref CommitRef, held []RedactUnit) ([]string, error) {
	owner := make([]string, len(held))
	if len(held) == 0 {
		return owner, nil
	}
	idx, err := LoadIndex(ctx, st, org, vol, ref)
	if err != nil {
		return nil, err
	}
	err = idx.Walk(ctx, "", func(e *Entry) bool {
		if e.Type != TypeFile {
			return true
		}
		for _, x := range e.Extents {
			lo, hi := int64(x.ImageOff)&^(FSBlockSize-1), int64(x.ImageOff+x.Len)
			k := sort.Search(len(held), func(i int) bool { return held[i].Off >= lo })
			for ; k < len(held) && held[k].Off < hi; k++ {
				if owner[k] == "" {
					owner[k] = e.Path
				}
			}
		}
		return true
	})
	return owner, err
}

// FileHashes is the set of candidate units that ref serves in its files: a
// redacted commit's base, whose own content is not the commit's.
func (s *RedactScan) FileHashes(ctx context.Context, ref CommitRef) (map[SHA]bool, error) {
	_, held, err := s.hits(ctx, ref)
	if err != nil {
		return nil, err
	}
	owner, err := fileOwners(ctx, s.st, s.org, s.vol, ref, held)
	if err != nil {
		return nil, err
	}
	out := map[SHA]bool{}
	for k, u := range held {
		if owner[k] != "" {
			out[u.Hash] = true
		}
	}
	return out, nil
}

// Holds reports what commit h holds, at any offset, of the units whose
// hashes are in want.
func (s *RedactScan) Holds(ctx context.Context, h CommitRef, want map[SHA]bool) (RedactHold, error) {
	out := RedactHold{CommitID: h.CommitID}
	l, all, err := s.hits(ctx, h)
	if err != nil {
		return out, err
	}
	var held []RedactUnit
	for _, u := range all {
		if want[u.Hash] {
			held = append(held, u)
		}
	}
	if len(held) == 0 {
		return out, nil
	}
	owner, err := fileOwners(ctx, s.st, s.org, s.vol, h, held)
	if err != nil {
		return out, err
	}
	j, err := readJournal(l)
	if err != nil {
		return out, err
	}
	bm := newBlockMap(l, FSBlockSize)
	live := map[[2]string]int{}
	for k, u := range held {
		switch {
		case owner[k] != "":
			live[[2]string{"file", owner[k]}]++
		case j.has(u.Off) && j.clean:
			out.Journal = append(out.Journal, u.Off)
		case j.has(u.Off) || j.super == u.Off:
			live[[2]string{"journal", ""}]++
		case bm.used(uint64(u.Off / FSBlockSize)):
			live[[2]string{"metadata", ""}]++
		default:
			out.Residue = append(out.Residue, u.Off)
		}
	}
	for k, n := range live {
		out.Live = append(out.Live, RedactLive{Owner: k[0], Path: k[1], Units: n})
	}
	sort.Slice(out.Live, func(a, b int) bool {
		if out.Live[a].Owner != out.Live[b].Owner {
			return out.Live[a].Owner < out.Live[b].Owner
		}
		return out.Live[a].Path < out.Live[b].Path
	})
	return out, nil
}

// ScrubImage zeroes units (sorted offsets) of commit h's image and returns
// the new image's raw image.json and sha, with the objects to upload first
// (blocks and map segments; never image.json itself, which the caller puts in
// place once the control plane takes the new sha).
func ScrubImage(ctx context.Context, st BlockStore, org, vol string, h CommitRef, units []int64) (raw []byte, sha string, ups []Upload, err error) {
	img, err := LoadImage(ctx, st, org, vol, h)
	if err != nil {
		return nil, "", nil, err
	}
	l := NewLayered(ctx, st, org, img, 0)
	l.SpillToStore()
	for _, off := range units {
		if err := l.Zero(off, FSBlockSize); err != nil {
			return nil, "", nil, err
		}
	}
	dir := RefDir(org, vol, h)
	_, sha, all, _, err := l.Prepare(ctx, dir)
	if err != nil {
		return nil, "", nil, err
	}
	for _, u := range all {
		if u.File == dir+"/image.json" {
			raw = u.Raw
			continue
		}
		ups = append(ups, u)
	}
	if raw == nil {
		return nil, "", nil, errors.New("volimg: scrub prepared no image.json")
	}
	return raw, sha, ups, nil
}

// journal is an image's ext4 journal as the redaction needs it.
type journal struct {
	super int64          // image offset of the journal superblock; -1: none
	log   []int64        // image offsets of every other journal unit
	set   map[int64]bool // log as a set
	clean bool           // the superblock says the log is empty (s_start 0)
	at    map[uint64]int64
}

func (j journal) has(off int64) bool { return j.set[off] }

// jbd2 block types and tag flags (include/linux/jbd2.h).
const (
	jbd2Descriptor = 1
	jbd2Commit     = 2
	jbd2Revoke     = 5
	jbd2SameUUID   = 2
	jbd2LastTag    = 8
	jbd2Feat64     = 0x2
	jbd2FeatCsum2  = 0x8
	jbd2FeatCsum3  = 0x10
	jbd2FeatFC     = 0x20
)

// loggedFileData returns the image offsets of the journal blocks that an
// intact transaction logged for a home block (filesystem block number) that
// keep accepts. Intact: a descriptor block, the blocks its tags name, more
// descriptors of the same sequence and then a commit block of that sequence,
// each where the log puts it. A transaction a later one overwrote in part is
// skipped whole, so a block is never taken for another block's copy.
func (j journal) loggedFileData(img ImageIO, keep func(blk uint64) bool) ([]int64, error) {
	if j.super < 0 || len(j.at) == 0 {
		return nil, nil
	}
	js := make([]byte, 1024)
	if _, err := img.ReadAt(js, j.super); err != nil {
		return nil, err
	}
	be := binary.BigEndian
	if be.Uint32(js[0:]) != jbd2Magic || be.Uint32(js[12:]) != FSBlockSize {
		return nil, nil
	}
	first, last := uint64(be.Uint32(js[20:])), uint64(be.Uint32(js[16:]))
	incompat := be.Uint32(js[40:])
	if incompat&jbd2FeatFC != 0 {
		fc := uint64(be.Uint32(js[84:]))
		if fc == 0 {
			fc = 256
		}
		if fc >= last {
			return nil, nil
		}
		last -= fc
	}
	if first == 0 || first >= last {
		return nil, nil
	}
	is64, csum3, csum2 := incompat&jbd2Feat64 != 0, incompat&jbd2FeatCsum3 != 0, incompat&jbd2FeatCsum2 != 0
	tagBytes := 16
	if !csum3 {
		tagBytes = 12
		if csum2 {
			tagBytes += 2
		}
		if !is64 {
			tagBytes -= 4
		}
	}
	tail := 0
	if csum2 || csum3 {
		tail = 4
	}
	next := func(l uint64) uint64 {
		if l++; l >= last {
			return first
		}
		return l
	}
	buf := make([]byte, FSBlockSize)
	read := func(l uint64) (blockType, seq uint32, ok bool, err error) {
		off, mapped := j.at[l]
		if !mapped {
			return 0, 0, false, nil
		}
		if _, err := img.ReadAt(buf, off); err != nil {
			return 0, 0, false, err
		}
		if be.Uint32(buf[0:]) != jbd2Magic {
			return 0, 0, false, nil
		}
		return be.Uint32(buf[4:]), be.Uint32(buf[8:]), true, nil
	}
	var out []int64
	n := last - first
	for p := first; p < last; p++ {
		bt, seq, ok, err := read(p)
		if err != nil {
			return nil, err
		}
		if !ok || bt != jbd2Descriptor {
			continue
		}
		var got []int64
		q, steps, intact := p, uint64(0), false
	walk:
		for steps < n {
			// buf is a descriptor block of seq at q.
			var homes []uint64
			for o := 12; o+tagBytes <= FSBlockSize-tail; {
				blk := uint64(be.Uint32(buf[o:]))
				var flags uint32
				if csum3 {
					flags = be.Uint32(buf[o+4:])
				} else {
					flags = uint32(be.Uint16(buf[o+6:]))
				}
				if is64 {
					blk |= uint64(be.Uint32(buf[o+8:])) << 32
				}
				homes = append(homes, blk)
				o += tagBytes
				if flags&jbd2SameUUID == 0 {
					o += 16
				}
				if flags&jbd2LastTag != 0 {
					break
				}
			}
			for _, h := range homes {
				q, steps = next(q), steps+1
				if off, mapped := j.at[q]; mapped && keep(h) {
					got = append(got, off)
				}
			}
			for steps < n {
				q, steps = next(q), steps+1
				bt, s, ok, err := read(q)
				if err != nil {
					return nil, err
				}
				if !ok || s != seq {
					break walk
				}
				switch bt {
				case jbd2Commit:
					intact = true
					break walk
				case jbd2Descriptor:
					continue walk
				case jbd2Revoke:
					continue
				default:
					break walk
				}
			}
		}
		if intact {
			out = append(out, got...)
		}
	}
	return out, nil
}

// readJournal finds the journal inode's data units from the superblock, the
// inode table and the inode's extent tree. An image it cannot read that way
// has no journal units (nothing is zeroed in it as journal; a unit there that
// the bitmap counts in use is reported live).
func readJournal(img ImageIO) (journal, error) {
	j := journal{super: -1, set: map[int64]bool{}, at: map[uint64]int64{}}
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil {
		return j, err
	}
	le := binary.LittleEndian
	if le.Uint16(sb[56:]) != 0xEF53 || le.Uint32(sb[92:])&0x4 == 0 { // has_journal
		return j, nil
	}
	ino := le.Uint32(sb[224:])
	ipg := le.Uint32(sb[40:])
	isz := uint32(le.Uint16(sb[88:]))
	if le.Uint32(sb[76:]) == 0 { // revision 0: 128-byte inodes
		isz = 128
	}
	if ino == 0 || ipg == 0 || isz < 128 {
		return j, nil
	}
	bm := newBlockMap(img, FSBlockSize)
	if !bm.ok {
		return j, nil
	}
	g := uint64(ino-1) / uint64(ipg)
	d := bm.desc(g)
	if d == nil {
		return j, nil
	}
	loc := make([]uint64, g+1)
	loc[g] = bm.loc(d, 8, 0x28)
	r := newRawInodes(img, Geometry{BlockSize: FSBlockSize, InodesPerGroup: ipg, InodeSize: isz, ItableLoc: loc})
	raw := r.inode(ino)
	if raw == nil || le.Uint32(raw[32:])&inodeExtentsFL == 0 {
		return j, nil
	}
	var iblock [60]byte
	copy(iblock[:], raw[40:100])
	leaves(img, iblock[:], 5, func(logical, phys, n uint64) {
		for k := uint64(0); k < n; k++ {
			off := int64((phys + k) * FSBlockSize)
			j.at[logical+k] = off
			if logical+k == 0 {
				j.super = off
				continue
			}
			j.log = append(j.log, off)
			j.set[off] = true
		}
	})
	if j.super >= 0 {
		js := make([]byte, 1024)
		if _, err := img.ReadAt(js, j.super); err != nil {
			return j, err
		}
		be := binary.BigEndian
		j.clean = be.Uint32(js[0:]) == jbd2Magic && be.Uint32(js[28:]) == 0
	}
	return j, nil
}

// leaves walks an extent tree node and calls fn with each leaf extent's first
// logical block, first physical block and length. Index nodes are read off
// the image; a node it cannot read is skipped.
func leaves(img ImageIO, n []byte, depth int, fn func(logical, phys, n uint64)) {
	le := binary.LittleEndian
	if len(n) < 12 || le.Uint16(n[0:]) != 0xF30A {
		return
	}
	cnt := int(le.Uint16(n[2:]))
	if m := (len(n) - 12) / 12; cnt > m {
		cnt = m
	}
	if le.Uint16(n[6:]) == 0 {
		for i := 0; i < cnt; i++ {
			e := n[12+12*i:]
			l := uint64(le.Uint16(e[4:]))
			if l > 32768 {
				l -= 32768 // unwritten
			}
			start := uint64(le.Uint16(e[6:]))<<32 | uint64(le.Uint32(e[8:]))
			if l > 0 {
				fn(uint64(le.Uint32(e[0:])), start, l)
			}
		}
		return
	}
	if depth == 0 {
		return
	}
	for i := 0; i < cnt; i++ {
		e := n[12+12*i:]
		b := uint64(le.Uint16(e[8:]))<<32 | uint64(le.Uint32(e[4:]))
		if b == 0 {
			continue
		}
		buf := make([]byte, FSBlockSize)
		if _, err := img.ReadAt(buf, int64(b*FSBlockSize)); err != nil {
			continue
		}
		leaves(img, buf, depth-1, fn)
	}
}
