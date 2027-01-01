//go:build !linux

package client2

func mountReadahead(mp string, kb int) error { return nil }
