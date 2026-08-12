package main

import "testing"

func TestCommandDeliveryKeyDedupesRedeliveryButAllowsRetry(t *testing.T) {
	original := hostCommand{ID: "cmd_archive", Attempts: 0}
	redelivery := hostCommand{ID: "cmd_archive", Attempts: 0}
	retry := hostCommand{ID: "cmd_archive", Attempts: 1}

	if commandDeliveryKey(original) != commandDeliveryKey(redelivery) {
		t.Fatal("the same queue attempt must keep one dedupe identity")
	}
	if commandDeliveryKey(original) == commandDeliveryKey(retry) {
		t.Fatal("an intentional control-plane retry must get a fresh delivery identity")
	}
}
