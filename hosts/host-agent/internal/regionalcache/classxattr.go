package regionalcache

import (
	"os"

	"golang.org/x/sys/unix"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/chunkclass"
)

// An object's class is kept in an extended attribute on its own file, so a
// restarted node re-learns it from the same walk that rebuilds the index and
// no second file has to be kept consistent with the store. Best-effort in both
// directions: a filesystem without user xattrs loses the class at restart and
// the object loads as unknown, which ranks it with fills, never above them.
const classXattr = "user.pt.class"

func writeClassXattr(f *os.File, class uint8) {
	if class == 0 {
		return
	}
	_ = unix.Fsetxattr(int(f.Fd()), classXattr, []byte(chunkclass.Name(int(class))), 0)
}

func setClassXattr(path string, class uint8) {
	if class == 0 {
		return
	}
	_ = unix.Setxattr(path, classXattr, []byte(chunkclass.Name(int(class))), 0)
}

func readClassXattr(path string) uint8 {
	var buf [32]byte
	n, err := unix.Getxattr(path, classXattr, buf[:])
	if err != nil || n <= 0 || n > len(buf) {
		return 0
	}
	return uint8(chunkclass.Index(string(buf[:n])))
}
