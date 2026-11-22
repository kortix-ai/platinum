package main

// Per-request cost of the two substitution passes on the proxy hot path, for
// the feature evidence: header mode (a transform-written placeholder) against
// placeholder mode (a guest-written one, raw and inside Basic).

import (
	"net/http"
	"testing"
)

func benchArmed(ph string, guest bool) *armedSet {
	b := &armedBinding{
		placeholder: ph, value: []byte(secCred), allow: []string{secHostA},
		headers: map[string]bool{"Authorization": true}, guestPlaced: guest, basicOK: true,
	}
	return &armedSet{sandboxID: "sbx_bench", byPlaceholder: map[string]*armedBinding{ph: b}, values: [][]byte{b.value}, maxLen: len(b.value)}
}

func BenchmarkHeaderModeSubstitution(b *testing.B) {
	ph := secPlaceholder("bench-h")
	a := benchArmed(ph, false)
	rule := map[string]string{"Authorization": "Bearer " + ph}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		req := &http.Request{Header: http.Header{"Authorization": []string{"Bearer " + ph}}}
		if n, u := a.substituteRequest(req, rule, secHostA, 443, secHostA); n != 1 || u != 0 {
			b.Fatal("not substituted")
		}
	}
}

func BenchmarkPlaceholderModeSubstitution(b *testing.B) {
	ph := secPlaceholder("bench-p")
	a := benchArmed(ph, true)
	grant := []string{"authorization"}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		req := &http.Request{Header: http.Header{"Authorization": []string{"Bearer " + ph}}}
		if n, _ := a.substituteGuestRequest(req, grant, nil, secHostA, 443, secHostA); n != 1 {
			b.Fatal("not substituted")
		}
	}
}

func BenchmarkPlaceholderModeBasicSubstitution(b *testing.B) {
	ph := secPlaceholder("bench-b")
	a := benchArmed(ph, true)
	grant := []string{"authorization"}
	v := basicAuth("x-access-token", ph)
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		req := &http.Request{Header: http.Header{"Authorization": []string{v}}}
		if n, _ := a.substituteGuestRequest(req, grant, nil, secHostA, 443, secHostA); n != 1 {
			b.Fatal("not substituted")
		}
	}
}
