package volimg

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
)

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

var ulidMu sync.Mutex
var ulidLast [16]byte

// NewULID returns a monotonic ULID as its 16-byte binary form.
func NewULID() [16]byte {
	ulidMu.Lock()
	defer ulidMu.Unlock()
	var u [16]byte
	ms := uint64(time.Now().UnixMilli())
	u[0], u[1], u[2], u[3], u[4], u[5] = byte(ms>>40), byte(ms>>32), byte(ms>>24), byte(ms>>16), byte(ms>>8), byte(ms)
	if string(u[:6]) == string(ulidLast[:6]) {
		copy(u[6:], ulidLast[6:])
		for i := 15; i >= 6; i-- {
			u[i]++
			if u[i] != 0 {
				break
			}
		}
	} else {
		_, _ = rand.Read(u[6:])
	}
	ulidLast = u
	return u
}

// ULIDString encodes a binary ULID as 26 uppercase Crockford characters.
func ULIDString(u [16]byte) string {
	hi := binary.BigEndian.Uint64(u[:8])
	lo := binary.BigEndian.Uint64(u[8:])
	var out [26]byte
	// 128 bits into 26 base32 digits, most significant first (2 leading pad bits).
	for i := 25; i >= 0; i-- {
		out[i] = crockford[lo&31]
		lo = lo>>5 | hi<<59
		hi >>= 5
	}
	return string(out[:])
}

// ParseULID decodes 26 Crockford characters into the binary form.
func ParseULID(s string) ([16]byte, error) {
	var u [16]byte
	if len(s) != 26 || s[0] > '7' {
		return u, errors.New("volimg: bad ulid")
	}
	var hi, lo uint64
	for i := 0; i < 26; i++ {
		c := s[i]
		if c >= 'a' && c <= 'z' {
			c -= 'a' - 'A'
		}
		v := strings.IndexByte(crockford, c)
		if v < 0 {
			return u, errors.New("volimg: bad ulid")
		}
		hi = hi<<5 | lo>>59
		lo = lo<<5 | uint64(v)
	}
	binary.BigEndian.PutUint64(u[:8], hi)
	binary.BigEndian.PutUint64(u[8:], lo)
	return u, nil
}

// NewID returns "<prefix>_<ulid>", the id shape used for vc_, vu_ and friends.
func NewID(prefix string) string { return prefix + "_" + ULIDString(NewULID()) }

// VidOf returns the binary vid for a commit id "vc_<ulid>". A malformed id
// maps to the zero vid, which never equals a real one.
func VidOf(commitID string) [16]byte {
	u, err := ParseULID(strings.TrimPrefix(commitID, "vc_"))
	if err != nil {
		return [16]byte{}
	}
	return u
}

// VidString renders a vid for the API "version" field.
func VidString(v [16]byte) string {
	if v == ([16]byte{}) {
		return ""
	}
	return ULIDString(v)
}

// Key helpers. All keys are relative to the store root "P/vol/".

func shard(sha string) string { return sha[:2] + "/" + sha }

// ObjectKey is the content-addressed key of a block, map segment or index page.
func ObjectKey(org string, kind Kind, sha string) string {
	return org + "/" + string(kind) + "/" + shard(sha)
}

// TrashKey is where the CP sweep quarantines an object.
func TrashKey(org string, kind Kind, sha string) string {
	return org + "/trash/" + string(kind) + "/" + sha
}

// PlatformOrg is the pseudo-org holding the canonical empty images.
const PlatformOrg = "_platform"

// ValidCommitID reports whether id is a single safe commit identifier segment
// ("vc_" followed by 1..61 ASCII alphanumeric/underscore/hyphen characters) with
// no path separators or traversal components.
func ValidCommitID(id string) bool {
	if !strings.HasPrefix(id, "vc_") || len(id) < 4 || len(id) > 64 {
		return false
	}
	for i := 3; i < len(id); i++ {
		c := id[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

// CommitDir is the commit directory of a volume commit.
func CommitDir(org, volumeID, commitID string) string {
	return org + "/" + volumeID + "/commits/" + commitID
}

// SubDir is the cache directory of a derived sub_path image.
func SubDir(org, volumeID, commitID, subPath string) string {
	h := sha256.Sum256([]byte(subPath))
	return org + "/" + volumeID + "/sub/" + commitID + "/" + hex.EncodeToString(h[:])
}

// EmptyDir is the directory of the canonical empty image of a size class.
func EmptyDir(sizeGiB int) string {
	return PlatformOrg + "/empty/" + strconv.Itoa(sizeGiB)
}

// RefDir resolves where a CommitRef's image.json and index.bin live.
func RefDir(org, volumeID string, ref CommitRef) string {
	if ref.SubPath != "" {
		return SubDir(org, volumeID, ref.CommitID, ref.SubPath)
	}
	return CommitDir(org, volumeID, ref.CommitID)
}

// CleanPath normalizes an API or index path into the index form: relative,
// no leading or trailing slash, the root is "". It rejects NUL, "..", empty
// components that are not just repeated slashes, components over 255 bytes
// and totals over 4096 bytes.
func CleanPath(p string) (string, error) {
	if strings.IndexByte(p, 0) >= 0 {
		return "", errors.New("path contains NUL")
	}
	if len(p) > 4096 {
		return "", errors.New("path too long")
	}
	var parts []string
	for _, c := range strings.Split(p, "/") {
		switch c {
		case "", ".":
			continue
		case "..":
			return "", errors.New("path escapes the volume root")
		}
		if len(c) > 255 {
			return "", errors.New("path component too long")
		}
		parts = append(parts, c)
	}
	return strings.Join(parts, "/"), nil
}

// ValidName reports whether a directory entry name can be one component of
// an index path. The image is written by the guest, so a dirent can carry
// any bytes: a name with a '/', a NUL, or one that is "." or "..", would
// walk out of its directory once joined into a path (and out of a sub_path
// mount's subtree once the merge prefixes it).
func ValidName(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 255 && !strings.ContainsAny(name, "/\x00")
}

// ValidIndexPath reports whether p is already a clean index path: what
// CleanPath would return for it, unchanged.
func ValidIndexPath(p string) bool {
	c, err := CleanPath(p)
	return err == nil && c == p
}

// IsTransient reports a name the guest agent gives a file only while it
// writes it atomically (".pt-repl.<hash>.<nonce>.tmp"): never user data.
func IsTransient(p string) bool {
	b := BaseOf(p)
	return strings.HasPrefix(b, ".pt-repl.") && strings.HasSuffix(b, ".tmp")
}

// ParentOf returns the parent of an index path ("" for top-level entries).
func ParentOf(p string) string {
	if i := strings.LastIndexByte(p, '/'); i >= 0 {
		return p[:i]
	}
	return ""
}

// BaseOf returns the last component of an index path.
func BaseOf(p string) string { return path.Base("/" + p) }

// Join joins index paths, treating "" as the root.
func Join(a, b string) string {
	switch {
	case a == "":
		return b
	case b == "":
		return a
	}
	return a + "/" + b
}

// IsUnder reports whether p is dir itself or inside it.
func IsUnder(p, dir string) bool {
	return dir == "" || p == dir || strings.HasPrefix(p, dir+"/")
}

// Depth counts path components ("" is 0).
func Depth(p string) int {
	if p == "" {
		return 0
	}
	return strings.Count(p, "/") + 1
}
