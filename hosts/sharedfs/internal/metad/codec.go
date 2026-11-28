package metad

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// Binary inode records. JSON with base64 inline data made a 512-byte file's
// record ~850 bytes, and every inode write is stored twice (live row +
// history row), plus a third time in ("hist") on publish. The binary form is
// a 0x01 tag, varint fields, then the raw inline bytes. Records written by
// older builds start with '{' and still decode as JSON.

const (
	inodeV1 = 0x01
	// inodeV2: V1's fields, then an explicit C1 (uvarint length, 0 or 32
	// bytes) and the writer client id. Written only when Writer is set, so
	// records without one stay byte-identical to V1.
	inodeV2 = 0x03
	// inodeV3: V2's fields, then the chunk list root (LR: uvarint length,
	// 0 or 32 bytes). Written only when LR is set.
	inodeV3 = 0x04
)

func encInodeBin(in *wire2.Inode) []byte {
	b := make([]byte, 0, 48+len(in.Target)+len(in.Inline)+len(in.Writer))
	tag := byte(inodeV1)
	if in.Writer != "" {
		tag = inodeV2
	}
	lr, err := hex.DecodeString(in.LR)
	if err != nil || len(lr) != 32 {
		lr = nil
	}
	if lr != nil {
		tag = inodeV3
	}
	b = append(b, tag)
	b = binary.AppendUvarint(b, in.Ino)
	t := byte(0)
	if len(in.Type) > 0 {
		t = in.Type[0]
	}
	b = append(b, t)
	b = binary.AppendUvarint(b, uint64(in.Mode))
	b = binary.AppendUvarint(b, uint64(in.Uid))
	b = binary.AppendUvarint(b, uint64(in.Gid))
	b = binary.AppendVarint(b, in.Size)
	b = binary.AppendVarint(b, in.Mtime)
	b = binary.AppendVarint(b, in.Ctime)
	b = binary.AppendUvarint(b, uint64(in.Nlink))
	b = binary.AppendUvarint(b, in.Ver)
	b = binary.AppendVarint(b, int64(in.NChunks))
	b = binary.AppendUvarint(b, uint64(len(in.Target)))
	b = append(b, in.Target...)
	b = binary.AppendUvarint(b, uint64(len(in.Inline)))
	b = append(b, in.Inline...)
	c1, err := hex.DecodeString(in.C1)
	if err != nil || len(c1) != 32 {
		c1 = nil
	}
	if tag == inodeV2 || tag == inodeV3 {
		b = binary.AppendUvarint(b, uint64(len(c1)))
		b = append(b, c1...)
		if tag == inodeV3 {
			b = binary.AppendUvarint(b, uint64(len(lr)))
			b = append(b, lr...)
		}
		return appendStr(b, in.Writer)
	}
	return append(b, c1...) // optional trailer: small-file chunk name
}

var errBadInode = errors.New("bad inode record")

func decInodeBin(v []byte) (*wire2.Inode, error) {
	in := &wire2.Inode{}
	v2 := v[0] == inodeV2 || v[0] == inodeV3
	p := v[1:]
	uv := func() uint64 {
		x, n := binary.Uvarint(p)
		if n <= 0 {
			panic(errBadInode)
		}
		p = p[n:]
		return x
	}
	sv := func() int64 {
		x, n := binary.Varint(p)
		if n <= 0 {
			panic(errBadInode)
		}
		p = p[n:]
		return x
	}
	var err error
	func() {
		defer func() {
			if r := recover(); r != nil {
				err = errBadInode
			}
		}()
		in.Ino = uv()
		if len(p) == 0 {
			panic(errBadInode)
		}
		if p[0] != 0 {
			in.Type = typeStr(p[0])
		}
		p = p[1:]
		in.Mode, in.Uid, in.Gid = uint32(uv()), uint32(uv()), uint32(uv())
		in.Size, in.Mtime, in.Ctime = sv(), sv(), sv()
		in.Nlink = uint32(uv())
		in.Ver = uv()
		in.NChunks = int(sv())
		n := uv()
		if uint64(len(p)) < n {
			panic(errBadInode)
		}
		in.Target, p = string(p[:n]), p[n:]
		n = uv()
		if v2 {
			if uint64(len(p)) < n {
				panic(errBadInode)
			}
			if n > 0 {
				in.Inline = append([]byte(nil), p[:n]...)
			}
			p = p[n:]
			if c := uv(); c == 32 && len(p) >= 32 {
				in.C1, p = hex.EncodeToString(p[:32]), p[32:]
			} else if c != 0 {
				panic(errBadInode)
			}
			if v[0] == inodeV3 {
				if c := uv(); c == 32 && len(p) >= 32 {
					in.LR, p = hex.EncodeToString(p[:32]), p[32:]
				} else if c != 0 {
					panic(errBadInode)
				}
			}
			w := uv()
			if uint64(len(p)) != w {
				panic(errBadInode)
			}
			in.Writer = string(p)
			return
		}
		switch uint64(len(p)) {
		case n:
		case n + 32: // C1 trailer
			in.C1, p = hex.EncodeToString(p[n:]), p[:n]
		default:
			panic(errBadInode)
		}
		if n > 0 {
			in.Inline = append([]byte(nil), p...)
		}
	}()
	if err != nil {
		return nil, err
	}
	return in, nil
}

func typeStr(b byte) string {
	switch b {
	case 'f':
		return "f"
	case 'd':
		return "d"
	case 'l':
		return "l"
	}
	return string([]byte{b})
}

func decInode(v []byte) (*wire2.Inode, error) {
	if v == nil {
		return nil, nil
	}
	if len(v) > 0 && (v[0] == inodeV1 || v[0] == inodeV2 || v[0] == inodeV3) {
		return decInodeBin(v)
	}
	var in wire2.Inode
	if err := json.Unmarshal(v, &in); err != nil {
		return nil, err
	}
	return &in, nil
}

func encInode(in *wire2.Inode) []byte { return encInodeBin(in) }

// Binary log values. A log row held JSON events, each with its inode (and
// base64 inline data) and the writer's client id and epoch repeated; the log
// is the largest write per op and is read back by every metad's tailer. The
// binary row: tag 0x02, by, epoch, count, then per event a field bitmap and
// the present fields (inode in the binary record form). Rows written by
// older builds start with '{' or '[' and still decode as JSON.

const eventsV1 = 0x02

var evKinds = []string{wire2.EvCreate, wire2.EvMkdir, wire2.EvSymlink, wire2.EvLink, wire2.EvUnlink,
	wire2.EvRmdir, wire2.EvRename, wire2.EvAttr, wire2.EvPublish}

const (
	efParent = 1 << iota
	efName
	efParent2
	efName2
	efIno
	efIno2
	efFlags
	efInode
	efPrev
	efOverwrote
	efWall
	efOwnBy // by/epoch differ from the row header
	efKindStr
	efBatch // from a lease batch (no payload)
)

func appendStr(b []byte, s string) []byte {
	b = binary.AppendUvarint(b, uint64(len(s)))
	return append(b, s...)
}

func encEvents(evs []*wire2.Event) []byte {
	var by, ep string
	if len(evs) > 0 {
		by, ep = evs[0].By, evs[0].Epoch
	}
	b := []byte{eventsV1}
	b = appendStr(b, by)
	b = appendStr(b, ep)
	b = binary.AppendUvarint(b, uint64(len(evs)))
	for _, e := range evs {
		var f uint64
		kind := -1
		for i, k := range evKinds {
			if k == e.Kind {
				kind = i
			}
		}
		set := func(c bool, bit uint64) {
			if c {
				f |= bit
			}
		}
		set(e.Parent != 0, efParent)
		set(e.Name != "", efName)
		set(e.Parent2 != 0, efParent2)
		set(e.Name2 != "", efName2)
		set(e.Ino != 0, efIno)
		set(e.Ino2 != 0, efIno2)
		set(e.Flags != 0, efFlags)
		set(e.Inode != nil, efInode)
		set(e.Prev != 0, efPrev)
		set(e.Overwrote != "", efOverwrote)
		set(e.WallNs != 0, efWall)
		set(e.Batch, efBatch)
		set(e.By != by || e.Epoch != ep, efOwnBy)
		set(kind < 0, efKindStr)
		b = binary.AppendUvarint(b, f)
		if kind < 0 {
			b = appendStr(b, e.Kind)
		} else {
			b = append(b, byte(kind))
		}
		if f&efOwnBy != 0 {
			b = appendStr(b, e.By)
			b = appendStr(b, e.Epoch)
		}
		if f&efParent != 0 {
			b = binary.AppendUvarint(b, e.Parent)
		}
		if f&efName != 0 {
			b = appendStr(b, e.Name)
		}
		if f&efParent2 != 0 {
			b = binary.AppendUvarint(b, e.Parent2)
		}
		if f&efName2 != 0 {
			b = appendStr(b, e.Name2)
		}
		if f&efIno != 0 {
			b = binary.AppendUvarint(b, e.Ino)
		}
		if f&efIno2 != 0 {
			b = binary.AppendUvarint(b, e.Ino2)
		}
		if f&efFlags != 0 {
			b = binary.AppendUvarint(b, uint64(e.Flags))
		}
		if f&efInode != 0 {
			in := e.Inode
			if in.Writer != "" { // the writer stays in the record, never in events
				cp := *in
				cp.Writer = ""
				in = &cp
			}
			r := encInodeBin(in)
			b = binary.AppendUvarint(b, uint64(len(r)))
			b = append(b, r...)
		}
		if f&efPrev != 0 {
			b = binary.AppendUvarint(b, e.Prev)
		}
		if f&efOverwrote != 0 {
			b = appendStr(b, e.Overwrote)
		}
		if f&efWall != 0 {
			b = binary.AppendVarint(b, e.WallNs)
		}
	}
	return b
}

// decLogValue decodes one log row (binary or legacy JSON) into events.
func decLogValue(v []byte) ([]wire2.Event, error) {
	if len(v) == 0 {
		return nil, errBadEvents
	}
	switch v[0] {
	case '[':
		var es []wire2.Event
		err := json.Unmarshal(v, &es)
		return es, err
	case '{':
		var e wire2.Event
		err := json.Unmarshal(v, &e)
		return []wire2.Event{e}, err
	case eventsV1:
		return decEventsBin(v)
	}
	return nil, errBadEvents
}

var errBadEvents = errors.New("bad log row")

func decEventsBin(v []byte) (out []wire2.Event, err error) {
	p := v[1:]
	defer func() {
		if r := recover(); r != nil {
			out, err = nil, errBadEvents
		}
	}()
	uv := func() uint64 {
		x, n := binary.Uvarint(p)
		if n <= 0 {
			panic(errBadEvents)
		}
		p = p[n:]
		return x
	}
	str := func() string {
		n := uv()
		if uint64(len(p)) < n {
			panic(errBadEvents)
		}
		s := string(p[:n])
		p = p[n:]
		return s
	}
	by, ep := str(), str()
	n := uv()
	if n > uint64(len(p)) {
		panic(errBadEvents)
	}
	out = make([]wire2.Event, n)
	for i := range out {
		e := &out[i]
		f := uv()
		if f&efKindStr != 0 {
			e.Kind = str()
		} else {
			if len(p) == 0 || int(p[0]) >= len(evKinds) {
				panic(errBadEvents)
			}
			e.Kind = evKinds[p[0]]
			p = p[1:]
		}
		e.By, e.Epoch = by, ep
		if f&efOwnBy != 0 {
			e.By, e.Epoch = str(), str()
		}
		if f&efParent != 0 {
			e.Parent = uv()
		}
		if f&efName != 0 {
			e.Name = str()
		}
		if f&efParent2 != 0 {
			e.Parent2 = uv()
		}
		if f&efName2 != 0 {
			e.Name2 = str()
		}
		if f&efIno != 0 {
			e.Ino = uv()
		}
		if f&efIno2 != 0 {
			e.Ino2 = uv()
		}
		if f&efFlags != 0 {
			e.Flags = uint32(uv())
		}
		if f&efInode != 0 {
			r := str()
			in, err := decInodeBin([]byte(r))
			if err != nil {
				panic(err)
			}
			e.Inode = in
		}
		if f&efPrev != 0 {
			e.Prev = uv()
		}
		if f&efOverwrote != 0 {
			e.Overwrote = str()
		}
		if f&efWall != 0 {
			x, n := binary.Varint(p)
			if n <= 0 {
				panic(errBadEvents)
			}
			p = p[n:]
			e.WallNs = x
		}
		e.Batch = f&efBatch != 0
	}
	return out, nil
}
