//go:build !linux

package main

func kvmSupportedCPUID() []cpuidEntry { return nil }
