//go:build !linux

package main

func trySpawnReflink(what string, background bool, argv []string) bool { return false }
