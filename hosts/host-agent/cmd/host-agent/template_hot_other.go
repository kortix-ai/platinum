//go:build !linux

package main

// templateImageResident cannot measure off Linux (no SEEK_DATA / cachestat).
func templateImageResident(snapDir string) float64 { return -1 }
