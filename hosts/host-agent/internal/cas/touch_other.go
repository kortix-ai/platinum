//go:build !linux

package cas

func touchChunkAtime(string) {}
