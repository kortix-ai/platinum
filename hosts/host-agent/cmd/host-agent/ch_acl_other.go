//go:build !linux

package main

import "errors"

var errACLUnsupported = errors.New("POSIX ACLs are only supported on linux hosts")

func aclRead(string) (posixACL, error) { return nil, errACLUnsupported }

func aclWrite(string, posixACL) error { return errACLUnsupported }
