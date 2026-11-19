//go:build !race

package volimg

// raceEnabled: the race detector is on, and a test that scales with its
// change does not run its large size.
const raceEnabled = false
