//go:build race

package cas

// raceEnabled: the race detector is on (go test -race). Wall-clock assertions judge the detector then.
const raceEnabled = true
