//go:build linux

package main

import (
	"os"
	"path/filepath"
)

// templateImageResident is the share of the template image's data in the page
// cache (sampled like the resume warm's gate, residentDataSample), or -1 when it
// cannot be measured.
func templateImageResident(snapDir string) float64 {
	f, err := os.Open(filepath.Join(snapDir, "memory-ranges"))
	if err != nil {
		return -1
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return -1
	}
	exts, dataBytes := dataExtents(int(f.Fd()), fi.Size())
	return residentDataSample(f, exts, dataBytes)
}
