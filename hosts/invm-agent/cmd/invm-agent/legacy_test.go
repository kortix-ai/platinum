package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A --vol-exec freeze's watchdog may thaw only the freeze it was started
// for: once a thaw or a later freeze has retired its token it must do
// nothing, or it would thaw a freeze it does not own mid-commit.
func TestLegacyFreezeTokens(t *testing.T) {
	volLegacyStateDirOverride = t.TempDir()
	defer func() { volLegacyStateDirOverride = "" }()
	const serial = "pvtest0001"

	tok, _, ok := volLegacyArm(serial)
	if !ok {
		t.Fatal("arm failed")
	}
	if _, fail, ok := volLegacyArm(serial); ok || fail.Stderr != "already frozen" {
		t.Fatalf("second arm: ok=%v %+v; want already frozen", ok, fail)
	}
	if volLegacyClaim(serial, "someone-else") {
		t.Fatal("a foreign token claimed the freeze")
	}
	if !volLegacyClaim(serial, tok) {
		t.Fatal("the owner could not claim its freeze")
	}
	if volLegacyClaim(serial, tok) {
		t.Fatal("claimed twice")
	}

	// A thaw (or a resident freeze) disarms: the old watchdog then finds no
	// token, and a new freeze's watchdog has a different one.
	tok1, _, _ := volLegacyArm(serial)
	volLegacyDisarm(serial)
	tok2, _, ok := volLegacyArm(serial)
	if !ok || tok2 == tok1 {
		t.Fatalf("re-arm: ok=%v same token=%v", ok, tok2 == tok1)
	}
	if volLegacyClaim(serial, tok1) {
		t.Fatal("a retired watchdog claimed the next freeze")
	}
	if !volLegacyClaim(serial, tok2) {
		t.Fatal("the next freeze's watchdog could not claim it")
	}

	// The root filesystem's freeze uses its own slot.
	rt, _, ok := volLegacyArm(volRootFreezeKey)
	if !ok || !volLegacyRootDisarm() || volLegacyClaim(volRootFreezeKey, rt) || volLegacyRootDisarm() {
		t.Fatal("root freeze token")
	}
}

// A request too big for one argument comes in a file under /tmp, which is
// read once and removed; nothing else is accepted as a request file.
func TestVolExecRequestFile(t *testing.T) {
	b, err := volExecRequestBody([]string{`{"op":"vol_busy"}`})
	if err != nil || string(b) != `{"op":"vol_busy"}` {
		t.Fatalf("inline: %q %v", b, err)
	}
	p := volExecReqPrefix + "unittest" + randomHex(4) + ".json"
	if err := os.WriteFile(p, []byte(`{"op":"vol_apply"}`), 0o600); err != nil {
		t.Skipf("no /tmp: %v", err)
	}
	defer os.Remove(p)
	b, err = volExecRequestBody([]string{"@" + p})
	if err != nil || string(b) != `{"op":"vol_apply"}` {
		t.Fatalf("file: %q %v", b, err)
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatal("request file left behind")
	}
	other := filepath.Join(t.TempDir(), "req.json")
	_ = os.WriteFile(other, []byte(`{}`), 0o600)
	for _, a := range []string{"@" + other, "@" + volExecReqPrefix + "../etc/shadow", "@" + volExecReqPrefix + "x/y"} {
		if _, err := volExecRequestBody([]string{a}); err == nil {
			t.Errorf("%s accepted", a)
		}
	}
	if _, err := os.Stat(other); err != nil {
		t.Error("a file outside the prefix was removed")
	}
}
