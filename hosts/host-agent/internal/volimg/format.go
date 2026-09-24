package volimg

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
)

// CommitRef names an immutable image plus index (contract section 5).
type CommitRef struct {
	CommitID  string `json:"commitId"`
	ImageSha  string `json:"imageSha"`
	IndexSha  string `json:"indexSha"`
	SizeBytes int64  `json:"sizeBytes"`
	SubPath   string `json:"subPath,omitempty"`
}

// SHA is a raw sha256. The zero value in a map segment means a hole.
type SHA [32]byte

func (s SHA) IsZero() bool   { return s == SHA{} }
func (s SHA) String() string { return hex.EncodeToString(s[:]) }

// ParseSHA decodes 64 lowercase hex characters.
func ParseSHA(h string) (SHA, error) {
	var s SHA
	if len(h) != 64 {
		return s, errors.New("volimg: bad sha")
	}
	b, err := hex.DecodeString(h)
	if err != nil || hex.EncodeToString(b) != h {
		return s, errors.New("volimg: bad sha")
	}
	copy(s[:], b)
	return s, nil
}

// Sum hashes raw bytes.
func Sum(raw []byte) SHA { return SHA(sha256.Sum256(raw)) }

// ---- map segments ----

var (
	magicMap   = [4]byte{'P', 'T', 'V', 'M'}
	magicIndex = [4]byte{'P', 'T', 'V', 'I'}
	magicPage  = [4]byte{'P', 'T', 'V', 'P'}
	magicIno   = [4]byte{'P', 'T', 'V', 'N'}
)

// EncodeSegment serialises one map segment.
func EncodeSegment(blocks []SHA) []byte {
	out := make([]byte, 12+32*len(blocks))
	copy(out, magicMap[:])
	binary.LittleEndian.PutUint16(out[4:], 1)
	binary.LittleEndian.PutUint32(out[8:], uint32(len(blocks)))
	for i, b := range blocks {
		copy(out[12+32*i:], b[:])
	}
	return out
}

// DecodeSegment parses one map segment.
func DecodeSegment(raw []byte) ([]SHA, error) {
	if len(raw) < 12 || !bytes.Equal(raw[:4], magicMap[:]) || binary.LittleEndian.Uint16(raw[4:]) != 1 {
		return nil, errors.New("volimg: bad map segment header")
	}
	n := int(binary.LittleEndian.Uint32(raw[8:]))
	if n > SegmentBlocks || len(raw) != 12+32*n {
		return nil, errors.New("volimg: bad map segment length")
	}
	out := make([]SHA, n)
	for i := range out {
		copy(out[i][:], raw[12+32*i:])
	}
	return out, nil
}

// ---- image.json ----

// FSInfo is the fs section of image.json.
type FSInfo struct {
	Type      string `json:"type"`
	BlockSize int    `json:"blockSize"`
	UUID      string `json:"uuid"`
}

// ImageDesc is image.json. Segments hold hex shas; "" encodes null.
type ImageDesc struct {
	SizeBytes     int64
	Segments      []string
	FS            FSInfo
	NonZeroBlocks int64
}

// Marshal renders image.json canonically: fixed key order, no whitespace.
func (d ImageDesc) Marshal() []byte {
	var b bytes.Buffer
	b.WriteString(`{"v":1,"blockSize":1048576,"sizeBytes":`)
	b.WriteString(strconv.FormatInt(d.SizeBytes, 10))
	b.WriteString(`,"segmentBlocks":4096,"segments":[`)
	for i, s := range d.Segments {
		if i > 0 {
			b.WriteByte(',')
		}
		if s == "" {
			b.WriteString("null")
		} else {
			b.WriteString(`"` + s + `"`)
		}
	}
	b.WriteString(`],"fs":{"type":`)
	t, _ := json.Marshal(d.FS.Type)
	b.Write(t)
	b.WriteString(`,"blockSize":` + strconv.Itoa(d.FS.BlockSize) + `,"uuid":`)
	u, _ := json.Marshal(d.FS.UUID)
	b.Write(u)
	b.WriteString(`},"nonZeroBlocks":` + strconv.FormatInt(d.NonZeroBlocks, 10) + `}`)
	return b.Bytes()
}

// ParseImageDesc parses and validates image.json.
func ParseImageDesc(raw []byte) (ImageDesc, error) {
	var w struct {
		V             int       `json:"v"`
		BlockSize     int64     `json:"blockSize"`
		SizeBytes     int64     `json:"sizeBytes"`
		SegmentBlocks int       `json:"segmentBlocks"`
		Segments      []*string `json:"segments"`
		FS            FSInfo    `json:"fs"`
		NonZeroBlocks int64     `json:"nonZeroBlocks"`
	}
	if err := json.Unmarshal(raw, &w); err != nil {
		return ImageDesc{}, fmt.Errorf("volimg: image.json: %w", err)
	}
	if w.V != 1 || w.BlockSize != BlockSize || w.SegmentBlocks != SegmentBlocks || w.SizeBytes <= 0 || w.SizeBytes%BlockSize != 0 {
		return ImageDesc{}, errors.New("volimg: image.json: unsupported layout")
	}
	nblocks := w.SizeBytes / BlockSize
	if int64(len(w.Segments)) != (nblocks+SegmentBlocks-1)/SegmentBlocks {
		return ImageDesc{}, errors.New("volimg: image.json: segment count mismatch")
	}
	d := ImageDesc{SizeBytes: w.SizeBytes, FS: w.FS, NonZeroBlocks: w.NonZeroBlocks, Segments: make([]string, len(w.Segments))}
	for i, s := range w.Segments {
		if s != nil {
			if _, err := ParseSHA(*s); err != nil {
				return ImageDesc{}, errors.New("volimg: image.json: bad segment sha")
			}
			d.Segments[i] = *s
		}
	}
	return d, nil
}

// ---- index entries ----

// Entry types.
const (
	TypeFile    uint8 = 1
	TypeDir     uint8 = 2
	TypeSymlink uint8 = 3
	TypeFifo    uint8 = 4
	TypeSocket  uint8 = 5
	TypeChr     uint8 = 6
	TypeBlk     uint8 = 7
)

// Extent maps file bytes to image bytes. Holes are implicit.
type Extent struct {
	FileOff  uint64
	ImageOff uint64
	Len      uint64
}

// Entry is one index row (contract section 3).
type Entry struct {
	Path    string
	Type    uint8
	Mode    uint32
	UID     uint32
	GID     uint32
	Size    uint64
	MtimeNs int64
	CtimeNs int64
	Ino     uint64
	Igen    uint32
	Nlink   uint32
	Vid     [16]byte
	Target  string
	Xattrs  []byte
	Extents []Extent
}

// SameContent reports whether two entries describe the same object, ignoring
// the path and vid. It decides whether a dirty inode really changed.
func (e *Entry) SameContent(o *Entry) bool {
	if e.Type != o.Type || e.Mode != o.Mode || e.UID != o.UID || e.GID != o.GID || e.Size != o.Size ||
		e.MtimeNs != o.MtimeNs || e.CtimeNs != o.CtimeNs || e.Ino != o.Ino || e.Igen != o.Igen ||
		e.Nlink != o.Nlink || e.Target != o.Target || !bytes.Equal(e.Xattrs, o.Xattrs) || len(e.Extents) != len(o.Extents) {
		return false
	}
	for i := range e.Extents {
		if e.Extents[i] != o.Extents[i] {
			return false
		}
	}
	return true
}

func (e *Entry) encodedLen() int {
	return 2 + len(e.Path) + 1 + 4*3 + 8*3 + 8 + 4 + 4 + 8 + 16 + 2 + len(e.Target) + 2 + len(e.Xattrs) + 4 + 24*len(e.Extents)
}

func appendEntry(b []byte, e *Entry) []byte {
	le := binary.LittleEndian
	b = le.AppendUint16(b, uint16(len(e.Path)))
	b = append(b, e.Path...)
	b = append(b, e.Type)
	b = le.AppendUint32(b, e.Mode)
	b = le.AppendUint32(b, e.UID)
	b = le.AppendUint32(b, e.GID)
	b = le.AppendUint64(b, e.Size)
	b = le.AppendUint64(b, uint64(e.MtimeNs))
	b = le.AppendUint64(b, uint64(e.CtimeNs))
	b = le.AppendUint64(b, e.Ino)
	b = le.AppendUint32(b, e.Igen)
	b = le.AppendUint32(b, e.Nlink)
	b = append(b, e.Vid[:]...)
	b = le.AppendUint16(b, uint16(len(e.Target)))
	b = append(b, e.Target...)
	b = le.AppendUint16(b, uint16(len(e.Xattrs)))
	b = append(b, e.Xattrs...)
	b = le.AppendUint32(b, uint32(len(e.Extents)))
	for _, x := range e.Extents {
		b = le.AppendUint64(b, x.FileOff)
		b = le.AppendUint64(b, x.ImageOff)
		b = le.AppendUint64(b, x.Len)
	}
	return b
}

type reader struct {
	b   []byte
	err bool
}

func (r *reader) take(n int) []byte {
	if r.err || n < 0 || len(r.b) < n {
		r.err = true
		return make([]byte, max(n, 0))
	}
	v := r.b[:n]
	r.b = r.b[n:]
	return v
}
func (r *reader) u8() uint8   { return r.take(1)[0] }
func (r *reader) u16() uint16 { return binary.LittleEndian.Uint16(r.take(2)) }
func (r *reader) u32() uint32 { return binary.LittleEndian.Uint32(r.take(4)) }
func (r *reader) u64() uint64 { return binary.LittleEndian.Uint64(r.take(8)) }
func (r *reader) str16() string {
	return string(r.take(int(r.u16())))
}

func readEntry(r *reader) Entry {
	var e Entry
	e.Path = r.str16()
	e.Type = r.u8()
	e.Mode = r.u32()
	e.UID = r.u32()
	e.GID = r.u32()
	e.Size = r.u64()
	e.MtimeNs = int64(r.u64())
	e.CtimeNs = int64(r.u64())
	e.Ino = r.u64()
	e.Igen = r.u32()
	e.Nlink = r.u32()
	copy(e.Vid[:], r.take(16))
	e.Target = r.str16()
	if n := int(r.u16()); n > 0 {
		e.Xattrs = append([]byte(nil), r.take(n)...)
	}
	n := r.u32()
	if n > 1<<24 || uint64(n)*24 > uint64(len(r.b)) {
		r.err = true
		return e
	}
	if n > 0 {
		e.Extents = make([]Extent, n)
		for i := range e.Extents {
			e.Extents[i] = Extent{FileOff: r.u64(), ImageOff: r.u64(), Len: r.u64()}
		}
	}
	return e
}

// EncodePage serialises an index page. Entries must be sorted by path.
func EncodePage(entries []Entry) []byte {
	n := 10
	for i := range entries {
		n += entries[i].encodedLen()
	}
	b := make([]byte, 0, n)
	b = append(b, magicPage[:]...)
	b = binary.LittleEndian.AppendUint16(b, 1)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(entries)))
	for i := range entries {
		b = appendEntry(b, &entries[i])
	}
	return b
}

// DecodePage parses an index page.
func DecodePage(raw []byte) ([]Entry, error) {
	r := &reader{b: raw}
	if !bytes.Equal(r.take(4), magicPage[:]) || r.u16() != 1 {
		return nil, errors.New("volimg: bad index page header")
	}
	n := r.u32()
	if n > uint32(len(raw)/60+1) {
		return nil, errors.New("volimg: bad index page count")
	}
	out := make([]Entry, n)
	for i := range out {
		out[i] = readEntry(r)
	}
	if r.err || len(r.b) != 0 {
		return nil, errors.New("volimg: truncated index page")
	}
	return out, nil
}

// InoRow is one row of an ino page.
type InoRow struct {
	Ino  uint64
	Igen uint32
	Path string
}

func inoLess(a, b InoRow) bool {
	if a.Ino != b.Ino {
		return a.Ino < b.Ino
	}
	return a.Path < b.Path
}

// EncodeInoPage serialises an ino page.
func EncodeInoPage(rows []InoRow) []byte {
	b := make([]byte, 0, 10+len(rows)*40)
	b = append(b, magicIno[:]...)
	b = binary.LittleEndian.AppendUint16(b, 1)
	b = binary.LittleEndian.AppendUint32(b, uint32(len(rows)))
	for _, r := range rows {
		b = binary.LittleEndian.AppendUint64(b, r.Ino)
		b = binary.LittleEndian.AppendUint32(b, r.Igen)
		b = binary.LittleEndian.AppendUint16(b, uint16(len(r.Path)))
		b = append(b, r.Path...)
	}
	return b
}

// DecodeInoPage parses an ino page.
func DecodeInoPage(raw []byte) ([]InoRow, error) {
	r := &reader{b: raw}
	if !bytes.Equal(r.take(4), magicIno[:]) || r.u16() != 1 {
		return nil, errors.New("volimg: bad ino page header")
	}
	n := r.u32()
	if n > uint32(len(raw)/14+1) {
		return nil, errors.New("volimg: bad ino page count")
	}
	out := make([]InoRow, n)
	for i := range out {
		out[i] = InoRow{Ino: r.u64(), Igen: r.u32(), Path: r.str16()}
	}
	if r.err || len(r.b) != 0 {
		return nil, errors.New("volimg: truncated ino page")
	}
	return out, nil
}

// PageRef is one row of the index root's page table.
type PageRef struct {
	FirstKey string
	Sha      SHA
	Entries  uint32
}

// InoPageRef is one row of the root's ino page table.
type InoPageRef struct {
	FirstIno uint64
	Sha      SHA
}

// Root is index.bin.
type Root struct {
	Flags      uint16
	EntryCount uint64
	Pages      []PageRef
	InoPages   []InoPageRef
}

// Encode serialises index.bin.
func (x *Root) Encode() []byte {
	b := make([]byte, 0, 24+len(x.Pages)*64+len(x.InoPages)*40)
	b = append(b, magicIndex[:]...)
	le := binary.LittleEndian
	b = le.AppendUint16(b, 1)
	b = le.AppendUint16(b, x.Flags)
	b = le.AppendUint64(b, x.EntryCount)
	b = le.AppendUint32(b, uint32(len(x.Pages)))
	for _, p := range x.Pages {
		b = le.AppendUint16(b, uint16(len(p.FirstKey)))
		b = append(b, p.FirstKey...)
		b = append(b, p.Sha[:]...)
		b = le.AppendUint32(b, p.Entries)
	}
	b = le.AppendUint32(b, uint32(len(x.InoPages)))
	for _, p := range x.InoPages {
		b = le.AppendUint64(b, p.FirstIno)
		b = append(b, p.Sha[:]...)
	}
	return b
}

// DecodeRoot parses index.bin.
func DecodeRoot(raw []byte) (*Root, error) {
	r := &reader{b: raw}
	if !bytes.Equal(r.take(4), magicIndex[:]) || r.u16() != 1 {
		return nil, errors.New("volimg: bad index.bin header")
	}
	x := &Root{Flags: r.u16(), EntryCount: r.u64()}
	n := r.u32()
	if n > uint32(len(raw)/38+1) {
		return nil, errors.New("volimg: bad index.bin page count")
	}
	x.Pages = make([]PageRef, n)
	for i := range x.Pages {
		x.Pages[i].FirstKey = r.str16()
		copy(x.Pages[i].Sha[:], r.take(32))
		x.Pages[i].Entries = r.u32()
	}
	m := r.u32()
	if m > uint32(len(raw)/40+1) {
		return nil, errors.New("volimg: bad index.bin ino page count")
	}
	x.InoPages = make([]InoPageRef, m)
	for i := range x.InoPages {
		x.InoPages[i].FirstIno = r.u64()
		copy(x.InoPages[i].Sha[:], r.take(32))
	}
	if r.err || len(r.b) != 0 {
		return nil, errors.New("volimg: truncated index.bin")
	}
	return x, nil
}
