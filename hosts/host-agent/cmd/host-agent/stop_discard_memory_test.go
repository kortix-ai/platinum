package main

import "testing"

// The caller's "stop without memory" holds for exactly the stop it came with:
// read once, then gone, so the stop after it saves memory again.
func TestStopDiscardMemoryHintIsForOneStop(t *testing.T) {
	id := "sbx_discard_memory_test"
	t.Cleanup(func() { noteStopDiscardMemory(id, false) })

	if stopDiscardsMemory(id) {
		t.Fatal("a stop nobody asked about must keep memory")
	}
	noteStopDiscardMemory(id, true)
	if !stopDiscardsMemory(id) {
		t.Fatal("the stop the caller asked to take without memory must discard it")
	}
	if stopDiscardsMemory(id) {
		t.Fatal("the hint must not outlive the stop that read it")
	}
	noteStopDiscardMemory(id, true)
	noteStopDiscardMemory(id, false) // the command's end clears an unread hint
	if stopDiscardsMemory(id) {
		t.Fatal("a cleared hint must not apply to the next stop")
	}
}
