//go:build !linux

package cas

import (
	"errors"
	"os"
)

func cloneSeed(dst, src *os.File) error { return errors.New("seed reflink unsupported") }
func clearSeedRange(dst *os.File, off, length int64) error {
	return errors.New("seed hole punch unsupported")
}
func seedChangeTime(fi os.FileInfo) int64 { return fi.ModTime().UnixNano() }
func seedFingerprint(fi os.FileInfo) seedVersion {
	return seedVersion{Size: fi.Size(), Modified: fi.ModTime().UnixNano()}
}
