package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestJuiceFSCheckpointAbortEffectDigestWireFixture is an emitter for the
// independent Bun fixture. The digest is produced by the production Go
// helper; Bun must consume the emitted JSON and independently reproduce it.
func TestJuiceFSCheckpointAbortEffectDigestWireFixture(t *testing.T) {
	dir := os.Getenv("PT_CHECKPOINT_ABORT_EFFECT_DIGEST_WIRE_DIR")
	if dir == "" {
		t.Skip("digest wire fixture requires an explicit artifact directory")
	}
	const aggregate = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const perHost = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"
	const checkpoint = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	const operation = "effect-v1_wire-utf8-safe"
	state := juicefsRecoveryAbsenceState{
		juicefsRecoveryAbsenceRequest: juicefsRecoveryAbsenceRequest{FrozenAggregateDigest: aggregate},
		CheckpointAbortEffectVersion:  juicefsRecoveryAbsenceCheckpointAbortEffectVersion,
		PerHostProofDigest:            perHost,
	}
	digest, err := juicefsRecoveryAbsenceCheckpointAbortEffectDigest(state, checkpoint, operation)
	if err != nil {
		t.Fatal(err)
	}
	parts := []string{"platinum-checkpoint-abort-effect-v1", aggregate, perHost, checkpoint, operation}
	canonical, err := json.Marshal(parts)
	if err != nil {
		t.Fatal(err)
	}
	artifact := struct {
		Parts     []string `json:"parts"`
		Canonical string   `json:"canonical"`
		Digest    string   `json:"digest"`
	}{Parts: parts, Canonical: string(canonical), Digest: digest}
	encoded, err := json.Marshal(artifact)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasSuffix(dir, string(filepath.Separator)) {
		dir += string(filepath.Separator)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "checkpoint-abort-effect-digest.json"), encoded, 0o600); err != nil {
		t.Fatal(err)
	}
}
