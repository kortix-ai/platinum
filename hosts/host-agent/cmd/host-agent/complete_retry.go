package main

import "time"

// completeRetryDelays: the waits between attempts to deliver a command's completion
// (POST /internal/hosts/:id/commands/complete). A completion is safe to repeat: the
// control plane finalizes a command only while its finished_at is unset, and a repeat
// answers as the first did.
//
// The first retry comes quickly because the usual refusal is one the next attempt
// clears: the control plane answers 503 when its database connection dropped under
// the statement (CONNECTION_CLOSED), and the next request takes another connection.
// Prod 2026-12-09, 100 creates at once: several completions were refused so, and
// each waited the old first backoff of 500 ms (then 1 s, 2 s) before the sandbox
// could be reported running, on the create's own clock. The whole window stays as
// long as before (~3.4 s against ~3.5 s), so a control plane that is really down is
// not hammered any harder.
var completeRetryDelays = []time.Duration{100 * time.Millisecond, 300 * time.Millisecond, time.Second, 2 * time.Second}

// postCompleteWithRetry delivers a completion with post, retrying after each delay
// in completeRetryDelays. It returns the last error, nil once one attempt succeeds.
func postCompleteWithRetry(post func() error, sleep func(time.Duration)) error {
	err := post()
	for _, d := range completeRetryDelays {
		if err == nil {
			return nil
		}
		sleep(d)
		err = post()
	}
	return err
}
