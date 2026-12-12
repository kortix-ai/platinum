//go:build race

package fileapi

// raceOn: the race detector slows and grows everything; tests skip the
// bounds it distorts (heap, latency).
const raceOn = true
