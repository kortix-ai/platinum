package volimg

import (
	"bytes"
	"context"
	"encoding/binary"
	"sort"
)

// Fixtures: nothing in the host writes format 3 packs or locators any more
// (volumes are format 2); the read path is tested against ones built here.

// EncodeLocator serialises a locator:
//
//	"PTVL" · u16 version=1 · u16 flags=0
//	u32 nPacks · nPacks × pack sha
//	u32 n      · n × { u32 pack (^0: none) · u64 off · u32 stored }
func EncodeLocator(l *Locator) []byte {
	pidx := map[SHA]uint32{}
	var packs []SHA
	for _, e := range l.Entries {
		if e.Known() {
			if _, ok := pidx[e.Pack]; !ok {
				pidx[e.Pack] = 0
				packs = append(packs, e.Pack)
			}
		}
	}
	sort.Slice(packs, func(i, j int) bool { return bytes.Compare(packs[i][:], packs[j][:]) < 0 })
	for i, p := range packs {
		pidx[p] = uint32(i)
	}
	le := binary.LittleEndian
	b := make([]byte, 0, 16+32*len(packs)+locEntryLen*len(l.Entries))
	b = append(b, magicLocator[:]...)
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, 0)
	b = le.AppendUint32(b, uint32(len(packs)))
	for _, p := range packs {
		b = append(b, p[:]...)
	}
	b = le.AppendUint32(b, uint32(len(l.Entries)))
	for _, e := range l.Entries {
		if !e.Known() {
			b = le.AppendUint32(b, locNone)
			b = le.AppendUint64(b, 0)
			b = le.AppendUint32(b, 0)
			continue
		}
		b = le.AppendUint32(b, pidx[e.Pack])
		b = le.AppendUint64(b, e.Off)
		b = le.AppendUint32(b, e.Stored)
	}
	return b
}

func (s *S3Store) PutLocator(ctx context.Context, org string, seg SHA, l *Locator) error {
	if err := s.put(ctx, s.key(ObjectKey(org, KindLocs, seg.String())), Encode(EncodeLocator(l))); err != nil {
		return err
	}
	locatorMiss.drop(org + "/" + seg.String())
	return nil
}

func (m *MemStore) PutLocator(_ context.Context, org string, seg SHA, l *Locator) error {
	m.set(ObjectKey(org, KindLocs, seg.String()), Encode(EncodeLocator(l)))
	return nil
}

// NewWholePackBuilder starts an empty whole-block pack: each chunk (a whole
// block) is a frame of its own, and the footer says so (PackFlagWhole).
func NewWholePackBuilder() *PackBuilder {
	p := newPackBuilder(1)
	p.flags = PackFlagWhole
	return p
}
