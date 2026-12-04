package volimg

// Redaction (volume.gateway.redact): the bytes a set of commits wrote,
// found again in every other commit of the volume and zeroed where they are
// residue.
//
// A redacted commit's content is measured in 4 KiB filesystem units: the
// data units of each regular file the commit added or changed against its
// base (Diff), and the units of its journal, whose bytes differ from the
// base's at the same image offset and are not all zeros. The journal counts
// because a guest that mounts the volume with data=journal logs file data
// there; with the default data=ordered it logs metadata only. File bytes are
// never inside an inode or an xattr: pt-volfs mkfs makes every volume without
// inline_data (ext4features.go), and a commit that carries it is refused.
//
// A holder is any other commit whose unit at the same offset still holds the
// same bytes: the same 1 MiB block sha, or a unit that hashes the same.
// Files never move inside ext4 without being written, so a unit that kept
// its bytes kept its offset. Each unit a holder holds is one of
//
//   - live: a regular file of the holder owns it (its path), the holder's
//     journal owns it and the journal is not clean, or the bitmap counts it
//     in use and no file of the index owns it (metadata, an open unlinked
//     file). Live content is never changed: the caller is told.
//   - journal: a unit of a clean journal's log (the journal superblock says
//     the log is empty: s_start 0). No transaction is read from it again.
//   - residue: a unit the block bitmap counts free. The files API frees an
//     overwritten or removed file's units without zeroing them (pt-volfs has
//     no discard), so a later commit keeps the old bytes there.
//
// The scrub zeroes the journal and residue units only, so every file of a
// scrubbed holder reads byte for byte as before.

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
	Off     int64
	Hash    SHA
	Block   SHA
	Journal bool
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

// RedactedUnits returns the units commit r wrote against base, and the paths
// of the files it added or changed (sorted).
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
	units := map[int64]RedactUnit{}
	rbuf, bbuf := make([]byte, FSBlockSize), make([]byte, FSBlockSize)
	add := func(off int64, journal bool) error {
		if _, ok := units[off]; ok || off < 0 || off+FSBlockSize > rImg.Desc.SizeBytes {
			return nil
		}
		i := off / BlockSize
		rs, ok := rImg.BlockSHA(i)
		if !ok {
			return nil // a hole reads as zeros
		}
		bs, bok := bImg.BlockSHA(i)
		if bok && bs == rs {
			return nil
		}
		if _, err := rl.ReadAt(rbuf, off); err != nil {
			return err
		}
		if IsZero(rbuf) {
			return nil
		}
		if bok && off+FSBlockSize <= bImg.Desc.SizeBytes {
			if _, err := bl.ReadAt(bbuf, off); err != nil {
				return err
			}
			if bytes.Equal(rbuf, bbuf) {
				return nil
			}
		}
		units[off] = RedactUnit{Off: off, Hash: Sum(rbuf), Block: rs, Journal: journal}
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
	j, err := readJournal(rl)
	if err != nil {
		return nil, nil, err
	}
	for _, off := range j.log {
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

// RedactHolds reports what commit h holds of units (RedactedUnits of every
// redacted commit, sorted by offset).
func RedactHolds(ctx context.Context, st BlockStore, org, vol string, h CommitRef, units []RedactUnit) (RedactHold, error) {
	out := RedactHold{CommitID: h.CommitID}
	img, err := LoadImage(ctx, st, org, vol, h)
	if err != nil {
		return out, err
	}
	l := NewLayered(ctx, st, org, img, 64<<20)
	buf := make([]byte, FSBlockSize)
	var held []RedactUnit
	for _, u := range units {
		if u.Off+FSBlockSize > img.Desc.SizeBytes {
			continue
		}
		s, ok := img.BlockSHA(u.Off / BlockSize)
		if !ok {
			continue
		}
		if s != u.Block {
			if _, err := l.ReadAt(buf, u.Off); err != nil {
				return out, err
			}
			if Sum(buf) != u.Hash {
				continue
			}
		}
		if len(held) == 0 || held[len(held)-1].Off != u.Off {
			held = append(held, u)
		}
	}
	if len(held) == 0 {
		return out, nil
	}
	// Owners: every regular file's extents, against the held offsets.
	owner := make([]string, len(held))
	idx, err := LoadIndex(ctx, st, org, vol, h)
	if err != nil {
		return out, err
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
}

func (j journal) has(off int64) bool { return j.set[off] }

// readJournal finds the journal inode's data units from the superblock, the
// inode table and the inode's extent tree. An image it cannot read that way
// has no journal units (nothing is zeroed in it as journal; a unit there that
// the bitmap counts in use is reported live).
func readJournal(img ImageIO) (journal, error) {
	j := journal{super: -1, set: map[int64]bool{}}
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
