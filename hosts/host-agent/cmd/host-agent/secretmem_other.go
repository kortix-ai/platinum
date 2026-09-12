//go:build !linux

package main

// Non-Linux (dev machines, e.g. macOS) stubs for the credential arena's kernel
// hygiene. mlock/madvise/prctl semantics differ enough per platform that a
// "close enough" port would be worse than an honest refusal: the host-agent
// only ever holds a credential on Linux, and secretlease.go treats an allocator
// error as "do not arm secrets", which is the correct answer here.

import "errors"

var errSecretMemUnsupported = errors.New("the mlock'd credential arena requires Linux")

func secretMemAlloc(int) ([]byte, error) { return nil, errSecretMemUnsupported }

func secretMemAdvise([]byte) []string { return []string{"madvise unsupported off Linux"} }

func secretMemFree([]byte) {}

func setNotDumpable() error { return errSecretMemUnsupported }
