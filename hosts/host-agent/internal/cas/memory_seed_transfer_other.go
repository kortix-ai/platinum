//go:build !linux

package cas

import (
	"errors"
	"os"
)

func newMemorySeedFile(dir string) (*os.File, bool, error) {
	f, err := os.CreateTemp(dir, ".memory-seed-*")
	return f, false, err
}
func readonlyMemorySeed(f *os.File, _ bool) (*os.File, error) { return os.Open(f.Name()) }
func linkMemorySeed(_ *os.File, _ string) error {
	return errors.New("memory seed transfer unsupported")
}
