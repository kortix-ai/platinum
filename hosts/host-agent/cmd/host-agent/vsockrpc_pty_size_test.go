package main

import (
	"net/url"
	"testing"
)

func TestPTYRequestNamesTheSizeThatWasAskedFor(t *testing.T) {
	for asked, want := range map[string]string{
		"rows=50&cols=180": `{"op":"pty","rows":50,"cols":180}`,
		"cols=180":         `{"op":"pty","cols":180}`,
		// What the guest gets from every control plane that sends no size, and from one that sends none a window has.
		"":                    `{"op":"pty"}`,
		"rows=0&cols=-1":      `{"op":"pty"}`,
		"rows=1001&cols=wide": `{"op":"pty"}`,
	} {
		q, err := url.ParseQuery(asked)
		if err != nil {
			t.Fatal(err)
		}
		if got := string(ptyRequest(q)); got != want {
			t.Errorf("?%s: the guest is sent %s, want %s", asked, got, want)
		}
	}
}
