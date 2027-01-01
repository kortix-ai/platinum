//go:build linux

package vold

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"log"
	"os"
	"path/filepath"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// The replay mark of a mount: where the journal replay of its last landed
// crash cut ended, so the next crash cut replays only the transactions
// since (pt-volfs struct jinc).
//
// A crash cut of a running guest replays the guest's journal from the
// guest's own log tail, and its shield (shieldReplay) keeps the guest's
// device as the guest wrote it, journal included. The guest moves its tail
// only as it checkpoints, so every cut replayed again every transaction the
// cuts before it had replayed: under steady metadata churn most of the
// journal, each time. With the mark the helper replays from the mark, and
// each block the last replay left a logged version of (the carry) is judged
// as the whole replay would judge it. Each one the whole log would still
// replay is laid back from the base, which is the image that replay was
// committed in (layCarry): the result is the whole replay's, block for block.
//
// The mark belongs to one image: it is saved when its commit lands, with
// that commit's image sha, and used only while the mount's base is that
// image. A commit that fails or a host that dies before the landing leaves
// the older mark, which still names the base; anything else (another
// image, a damaged file, an older helper) replays the whole log.

const replayMarkFile = "journal.mark"

var replayMarkMagic = []byte("PTJM1\x00")

// encodeReplayMark: magic . u16 len . imageSha . 16 uuid . u32 seq . u32 blk .
// u32 n . n x (u64 blk . u32 seq) . u32 crc32c of all before it.
func encodeReplayMark(imageSha string, mk *volimg.JournalMark) []byte {
	b := make([]byte, 0, len(replayMarkMagic)+2+len(imageSha)+28+12*len(mk.Carry)+4)
	b = append(b, replayMarkMagic...)
	b = binary.LittleEndian.AppendUint16(b, uint16(len(imageSha)))
	b = append(b, imageSha...)
	b = append(b, mk.UUID[:]...)
	b = binary.LittleEndian.AppendUint32(b, mk.Seq)
	b = binary.LittleEndian.AppendUint32(b, mk.Block)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(mk.Carry)))
	for _, c := range mk.Carry {
		b = binary.LittleEndian.AppendUint64(b, c.Block)
		b = binary.LittleEndian.AppendUint32(b, c.Seq)
	}
	return binary.LittleEndian.AppendUint32(b, crc32.Checksum(b, crc32.MakeTable(crc32.Castagnoli)))
}

func decodeReplayMark(b []byte) (string, *volimg.JournalMark, error) {
	bad := errors.New("damaged replay mark")
	if len(b) < len(replayMarkMagic)+2+28+4 || !bytes.HasPrefix(b, replayMarkMagic) {
		return "", nil, bad
	}
	body, sum := b[:len(b)-4], binary.LittleEndian.Uint32(b[len(b)-4:])
	if crc32.Checksum(body, crc32.MakeTable(crc32.Castagnoli)) != sum {
		return "", nil, bad
	}
	p := body[len(replayMarkMagic):]
	n := int(binary.LittleEndian.Uint16(p))
	p = p[2:]
	if len(p) < n+28 {
		return "", nil, bad
	}
	sha := string(p[:n])
	p = p[n:]
	mk := &volimg.JournalMark{}
	copy(mk.UUID[:], p[:16])
	mk.Seq = binary.LittleEndian.Uint32(p[16:])
	mk.Block = binary.LittleEndian.Uint32(p[20:])
	c := binary.LittleEndian.Uint32(p[24:])
	p = p[28:]
	if uint64(len(p)) != uint64(c)*12 {
		return "", nil, bad
	}
	mk.Carry = make([]volimg.JournalCarry, c)
	for i := range mk.Carry {
		mk.Carry[i] = volimg.JournalCarry{Block: binary.LittleEndian.Uint64(p), Seq: binary.LittleEndian.Uint32(p[8:])}
		p = p[12:]
	}
	return sha, mk, nil
}

// loadReplayMark is the mount's mark when it belongs to imageSha (the
// base), else nil.
func (m *Mount) loadReplayMark(imageSha string) *volimg.JournalMark {
	if imageSha == "" {
		return nil
	}
	b, err := os.ReadFile(filepath.Join(m.dir, replayMarkFile))
	if err != nil {
		return nil
	}
	sha, mk, err := decodeReplayMark(b)
	if err != nil {
		log.Printf("[vold] %s: %v; replaying the whole journal", m.key(), err)
		return nil
	}
	if sha != imageSha {
		return nil
	}
	return mk
}

// saveReplayMark records mk as the mark of image imageSha, or removes the
// mark when mk is nil. Not synced: a mark lost or torn by a crash fails its
// checksum, and the next replay replays the whole log.
func (m *Mount) saveReplayMark(imageSha string, mk *volimg.JournalMark) {
	path := filepath.Join(m.dir, replayMarkFile)
	if mk == nil || imageSha == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			log.Printf("[vold] %s: remove the replay mark: %v", m.key(), err)
		}
		return
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, encodeReplayMark(imageSha, mk), 0o600); err != nil {
		log.Printf("[vold] %s: save the replay mark: %v", m.key(), err)
		_ = os.Remove(tmp)
		_ = os.Remove(path)
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		log.Printf("[vold] %s: save the replay mark: %v", m.key(), err)
		_ = os.Remove(tmp)
		_ = os.Remove(path)
	}
}

// layCarry lays back, from the base (the image the mark belongs to), each
// eligible carried block the epoch's device holds otherwise: a shield copy
// or a guest write over it. A block the epoch does not hold reads as the
// base already. It returns how many it laid.
func (m *Mount) layCarry(ctx context.Context, e *epoch, sc *Scratch, base *ImageMap, eligible []uint64) (int, error) {
	bv := view{ls: &layerSet{base: base}, br: commitReader{m}}
	units := sc.Size() / UnitSize
	buf := make([]byte, UnitSize)
	n := 0
	for _, b := range eligible {
		if b >= uint64(units) {
			return n, fmt.Errorf("a carried block (%d) is past the image", b)
		}
		u := int64(b)
		if e.bm.state(u) == unitNone {
			continue
		}
		if err := ctx.Err(); err != nil {
			return n, err
		}
		if err := bv.ReadAt(ctx, buf, u*UnitSize); err != nil {
			return n, err
		}
		if err := sc.WriteAt(ctx, buf, u*UnitSize); err != nil {
			return n, err
		}
		n++
	}
	return n, nil
}
