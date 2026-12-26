//go:build !linux

package main

import "errors"

type unsupportedThreadSched struct{}

func (unsupportedThreadSched) setPolicy(int, int) error { return errors.ErrUnsupported }
func (unsupportedThreadSched) policy(int) (int, error)  { return 0, errors.ErrUnsupported }

var prefaultSched threadSched = unsupportedThreadSched{}
