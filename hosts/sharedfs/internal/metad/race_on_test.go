//go:build race

package metad

// raceOn: the race detector slows every goroutine switch ~5-10x; latency
// bounds in tests scale by raceSlow.
const raceSlow = 5
