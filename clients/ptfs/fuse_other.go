//go:build !linux

package main

import "errors"

func mountFUSE(*Volume, string, bool, string, func()) error {
	return errors.New("FUSE is Linux-only here; use --nfs (the default on this OS)")
}
