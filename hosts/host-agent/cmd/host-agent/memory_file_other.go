//go:build !linux

package main

import (
	"errors"
	"os"
)

func memoryFile(string, []byte) (*os.File, error) {
	return nil, errors.New("no memory files on this system")
}
