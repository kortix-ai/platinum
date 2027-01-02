//go:build race

package client2

// raceOn: the race detector looks at every byte of a 1 MiB piece each time one is
// read or copied; tests with many cases of large files play a part of them.
const raceOn = true
