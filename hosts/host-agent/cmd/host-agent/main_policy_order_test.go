package main

import (
	"context"
	"reflect"
	"testing"
	"time"
)

func TestSerialHostCommandLoopPreservesPolicyOrder(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	commands := make(chan hostCommand, 3)
	commands <- hostCommand{ID: "apply"}
	commands <- hostCommand{ID: "compensate"}
	commands <- hostCommand{ID: "new-policy"}

	got := make(chan string, 3)
	go serialHostCommandLoop(ctx, commands, func(c hostCommand) {
		got <- c.ID
	})

	order := make([]string, 0, 3)
	for len(order) < 3 {
		select {
		case id := <-got:
			order = append(order, id)
		case <-time.After(time.Second):
			t.Fatalf("timed out after %v", order)
		}
	}
	if want := []string{"apply", "compensate", "new-policy"}; !reflect.DeepEqual(order, want) {
		t.Fatalf("execution order = %v, want %v", order, want)
	}
}
