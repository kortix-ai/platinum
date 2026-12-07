package nodefs

import (
	"encoding/binary"
	"unsafe"

	"github.com/hanwen/go-fuse/v2/fuse"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/nodefs/nodefswire"
)

// go-fuse trusts its peer to be a kernel. A guest is root in its VM and can
// send any bytes, and two of go-fuse's assumptions crash or exhaust the
// host process when they do not hold (both found by the framing fuzz):
//
//   - a request shorter than its opcode's fixed input struct is answered
//     EIO, but only after go-fuse has sliced past its end: a panic that
//     takes host-agent down with every guest's session;
//   - READ, READDIR(PLUS), GETXATTR, LISTXATTR and IOCTL allocate the reply
//     buffer the request's Size field asks for, up to 4 GiB.
//
// checkRequest refuses such requests before go-fuse sees them; the session
// is ended as malformed (a kernel never sends one).

// minIn is each opcode's fixed input size, header included, as go-fuse
// v2.11.0 reads it (fuse/opcode.go). Opcodes not listed have no fixed
// struct beyond the header.
var minIn = map[uint32]uintptr{
	34: unsafe.Sizeof(fuse.AccessIn{}),
	42: unsafe.Sizeof(fuse.InHeader{}) + 8,  // _BatchForgetIn
	37: unsafe.Sizeof(fuse.InHeader{}) + 16, // _BmapIn
	47: unsafe.Sizeof(fuse.CopyFileRangeIn{}),
	53: unsafe.Sizeof(fuse.CopyFileRangeIn{}), // COPY_FILE_RANGE_64
	35: unsafe.Sizeof(fuse.CreateIn{}),
	43: unsafe.Sizeof(fuse.FallocateIn{}),
	25: unsafe.Sizeof(fuse.FlushIn{}),
	2:  unsafe.Sizeof(fuse.ForgetIn{}),
	20: unsafe.Sizeof(fuse.FsyncIn{}),
	30: unsafe.Sizeof(fuse.FsyncIn{}),
	3:  unsafe.Sizeof(fuse.GetAttrIn{}),
	31: unsafe.Sizeof(fuse.LkIn{}),
	22: unsafe.Sizeof(fuse.GetXAttrIn{}),
	23: unsafe.Sizeof(fuse.GetXAttrIn{}),
	26: unsafe.Sizeof(fuse.InHeader{}) + 16, // INIT: protocol 7.x before the extensions
	36: unsafe.Sizeof(fuse.InterruptIn{}),
	39: unsafe.Sizeof(fuse.IoctlIn{}),
	13: unsafe.Sizeof(fuse.LinkIn{}),
	46: unsafe.Sizeof(fuse.LseekIn{}),
	9:  unsafe.Sizeof(fuse.MkdirIn{}),
	8:  unsafe.Sizeof(fuse.MknodIn{}),
	41: unsafe.Sizeof(fuse.NotifyRetrieveIn{}),
	14: unsafe.Sizeof(fuse.OpenIn{}),
	27: unsafe.Sizeof(fuse.OpenIn{}),
	40: unsafe.Sizeof(fuse.InHeader{}) + 24, // _PollIn
	15: unsafe.Sizeof(fuse.ReadIn{}),
	28: unsafe.Sizeof(fuse.ReadIn{}),
	44: unsafe.Sizeof(fuse.ReadIn{}),
	18: unsafe.Sizeof(fuse.ReleaseIn{}),
	29: unsafe.Sizeof(fuse.ReleaseIn{}),
	45: unsafe.Sizeof(fuse.RenameIn{}),
	12: unsafe.Sizeof(fuse.RenameIn{}), // go-fuse may read RENAME as RenameIn; Rename1In is smaller
	4:  unsafe.Sizeof(fuse.SetAttrIn{}),
	32: unsafe.Sizeof(fuse.LkIn{}),
	33: unsafe.Sizeof(fuse.LkIn{}),
	21: unsafe.Sizeof(fuse.SetXAttrIn{}),
	16: unsafe.Sizeof(fuse.WriteIn{}),
	52: unsafe.Sizeof(fuse.StatxIn{}),
}

// maxReplyAsk bounds the Size a request may ask go-fuse to allocate.
const maxReplyAsk = 1 << 16

func checkRequest(p []byte, maxIO int) string {
	op := binary.LittleEndian.Uint32(p[4:])
	if min, ok := minIn[op]; ok && uintptr(len(p)) < min {
		if op != 12 || uintptr(len(p)) < unsafe.Sizeof(fuse.Rename1In{}) {
			return "FUSE request shorter than its opcode's input"
		}
		// A real RENAME is Rename1In plus two names; go-fuse reads it as
		// RenameIn only for macOS's rename-swap capability, which a Linux
		// guest never negotiates.
	}
	h := nodefswire.FuseInHeaderLen
	switch op {
	case 15, 28, 44: // READ, READDIR, READDIRPLUS: ReadIn.Size
		if binary.LittleEndian.Uint32(p[h+16:]) > uint32(maxIO) {
			return "FUSE read larger than max_read"
		}
	case 22, 23: // GETXATTR, LISTXATTR: GetXAttrIn.Size
		if binary.LittleEndian.Uint32(p[h:]) > maxReplyAsk {
			return "FUSE xattr size too large"
		}
	case 39: // IOCTL: IoctlIn.OutSize
		if binary.LittleEndian.Uint32(p[h+28:]) > maxReplyAsk {
			return "FUSE ioctl size too large"
		}
	}
	return ""
}
