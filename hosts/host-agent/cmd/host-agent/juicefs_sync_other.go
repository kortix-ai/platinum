//go:build !linux

package main

import "errors"

var juicefsSyncFS = func(string) error {
	return errors.New("JuiceFS host flush requires Linux")
}

func juicefsSyncFSOpenENOENT(error) bool { return false }
