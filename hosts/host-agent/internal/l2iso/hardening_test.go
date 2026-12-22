package l2iso

import (
	"strings"
	"testing"
)

func TestValidateElemRejectsInjection(t *testing.T) {
	if err := ValidateElem(SetTapIP, Elem{Tap: "pt-tap-1", Val: "10.42.0.5"}); err != nil {
		t.Fatalf("valid ipv4 rejected: %v", err)
	}
	if err := ValidateElem(SetTapMAC, Elem{Tap: "pt-tap-1", Val: "02:42:00:00:00:05"}); err != nil {
		t.Fatalf("valid mac rejected: %v", err)
	}
	if err := ValidateElem(SetTapIP6, Elem{Tap: "pt-tap-1", Val: "fd11:17ec:184c::a2a:5"}); err != nil {
		t.Fatalf("valid ipv6 rejected: %v", err)
	}

	bad := []struct {
		set string
		e   Elem
	}{
		{SetTapMAC, Elem{Tap: "pt-tap-1", Val: "02:42:00:00:00:05 }\nflush table bridge pt_l2_v1"}},
		{SetTapIP, Elem{Tap: "pt-tap-1", Val: "10.42.0.5 }\nflush"}},
		{SetTapIP, Elem{Tap: "pt-tap-1;drop", Val: "10.42.0.5"}},
		{SetTapIP, Elem{Tap: "way-too-long-interface-name", Val: "10.42.0.5"}},
		{SetTapIP6, Elem{Tap: "pt-tap-1", Val: "10.42.0.5"}},
	}
	for _, tc := range bad {
		if err := ValidateElem(tc.set, tc.e); err == nil {
			t.Errorf("expected error for set=%s elem=%+v", tc.set, tc.e)
		}
	}
}

func TestAntispoofRulesBlockIPv6ExtensionHeadersTowardND(t *testing.T) {
	rules := AntispoofRules(ModeEnforce)
	found := false
	for _, r := range rules {
		if strings.Contains(r, "ip6 nexthdr { 0, 43, 44, 60 }") && strings.Contains(r, "drop") {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected IPv6 extension-header ND guard in AntispoofRules, got:\n%s", strings.Join(rules, "\n"))
	}
}

func BenchmarkValidateElem(b *testing.B) {
	e := Elem{Tap: "pt-tap-42", Val: "02:42:00:00:00:2a"}
	for i := 0; i < b.N; i++ {
		if err := ValidateElem(SetTapMAC, e); err != nil {
			b.Fatal(err)
		}
	}
}
