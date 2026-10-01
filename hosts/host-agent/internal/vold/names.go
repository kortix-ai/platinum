package vold

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// DeviceNames is the only place a mount's CH id, virtio serial and block node
// path are built.
//
//   - CH id: vol-<mountId>-g<N>. Never collides with the legacy vol_<volumeId>.
//   - serial: "pv" + base32lower(sha256(mountId))[0:12] + "-" + base36(gen),
//     at most 20 bytes (the virtio-blk limit).
//   - node: <jailDir>/vol/<mountId>.g<N>, a block node mknod'ed from the
//     backend's dev_t. It is what CH records in its snapshot config, so it
//     must stay stable across agent restarts and backend recovery.
func DeviceNames(mountID string, gen int, jailDir string) (chID, serial, node string) {
	chID = fmt.Sprintf("vol-%s-g%d", mountID, gen)
	serial = Serial(mountID, gen)
	node = filepath.Join(jailDir, "vol", fmt.Sprintf("%s.g%d", mountID, gen))
	return
}

var b32 = base32.StdEncoding.WithPadding(base32.NoPadding)

// Serial is the virtio-blk serial of a mount generation.
func Serial(mountID string, gen int) string {
	sum := sha256.Sum256([]byte(mountID))
	s := "pv" + strings.ToLower(b32.EncodeToString(sum[:]))[:12] + "-" + strconv.FormatInt(int64(gen), 36)
	if len(s) > 20 {
		s = s[:20]
	}
	return s
}

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

var (
	ulidMu   sync.Mutex
	ulidLast [16]byte
)

// NewID mints prefix_<ulid>, monotonic within this process.
func NewID(prefix string) string {
	var u [16]byte
	ms := uint64(time.Now().UnixMilli())
	ulidMu.Lock()
	binary.BigEndian.PutUint16(u[0:2], uint16(ms>>32))
	binary.BigEndian.PutUint32(u[2:6], uint32(ms))
	if u[0] == ulidLast[0] && u[1] == ulidLast[1] && string(u[2:6]) == string(ulidLast[2:6]) {
		u = ulidLast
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
	ulidMu.Unlock()
	return prefix + "_" + encodeULID(u)
}

func encodeULID(u [16]byte) string {
	// 128 bits into 26 base32 characters, most significant first.
	hi := binary.BigEndian.Uint64(u[0:8])
	lo := binary.BigEndian.Uint64(u[8:16])
	var out [26]byte
	for i := 25; i >= 0; i-- {
		out[i] = crockford[lo&31]
		lo = lo>>5 | hi<<59
		hi >>= 5
	}
	return string(out[:])
}
