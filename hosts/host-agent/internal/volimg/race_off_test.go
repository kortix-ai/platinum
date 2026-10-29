//go:build !race

package volimg

// raceEnabled: the race detector is on, and a test that scales with its
// change runs a smaller one.
const raceEnabled = false
