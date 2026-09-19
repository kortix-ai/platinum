package main

import (
	"encoding/json"
	"testing"
)

// A Git worktree is an ordinary RW JuiceFS attachment, exported from
// `workspaces/<workspace id>` below the authorized volume. Nothing creates that
// directory before the attach: the workspace bootstrap only runs once the
// control plane has proof of a live guest export, so the attach is what must
// make it. The declaration that allows it is honoured only for the exact
// control-plane-derived pairing, so a normal attachment can never reach the
// directory-creating branch by naming a workspace.
func TestJuiceFSGitWorkspaceAttachmentDeclaration(t *testing.T) {
	base := juicefsAttachmentMeta{
		AttachmentID: "vatt_git", VolumeID: "vol_1", OrganizationID: "org_1", SandboxID: "sbx_1",
		MountPath: "/mnt/workspace", Subpath: "workspaces/jfgw_1", Mode: "rw",
		GitWorkspaceID: "jfgw_1", AttachEpoch: 1,
	}
	if err := validateJuiceFSGitWorkspaceAttachment(base); err != nil {
		t.Fatalf("exact workspace pairing must be accepted: %v", err)
	}
	// An attachment that claims no workspace is an ordinary attachment and is
	// left entirely alone.
	plain := base
	plain.GitWorkspaceID, plain.Subpath = "", "data"
	if err := validateJuiceFSGitWorkspaceAttachment(plain); err != nil {
		t.Fatalf("an ordinary attachment must not be affected: %v", err)
	}

	for name, mutate := range map[string]func(*juicefsAttachmentMeta){
		"subpath names a different workspace": func(m *juicefsAttachmentMeta) { m.Subpath = "workspaces/jfgw_2" },
		"subpath is not a workspace at all":   func(m *juicefsAttachmentMeta) { m.Subpath = "data" },
		"subpath is the volume root":          func(m *juicefsAttachmentMeta) { m.Subpath = "" },
		"subpath nests below the workspace":   func(m *juicefsAttachmentMeta) { m.Subpath = "workspaces/jfgw_1/sub" },
		"read-only export":                    func(m *juicefsAttachmentMeta) { m.Mode = "ro" },
		"traversal in the workspace id":       func(m *juicefsAttachmentMeta) { m.GitWorkspaceID, m.Subpath = "../../..", "workspaces/../../.." },
		"separator in the workspace id":       func(m *juicefsAttachmentMeta) { m.GitWorkspaceID, m.Subpath = "a/b", "workspaces/a/b" },
		"null byte in the workspace id":       func(m *juicefsAttachmentMeta) { m.GitWorkspaceID, m.Subpath = "a\x00b", "workspaces/a\x00b" },
	} {
		meta := base
		mutate(&meta)
		if err := validateJuiceFSGitWorkspaceAttachment(meta); err == nil {
			t.Fatalf("%s must be refused", name)
		}
	}
}

// The workspace identity is export authority: a replay that changes it is a
// different export and must not be mistaken for the same attachment.
func TestJuiceFSGitWorkspaceIdentityIsExportAuthority(t *testing.T) {
	a := juicefsAttachmentMeta{
		AttachmentID: "vatt_git", VolumeID: "vol_1", OrganizationID: "org_1", SandboxID: "sbx_1",
		MountPath: "/mnt/workspace", Subpath: "workspaces/jfgw_1", Mode: "rw",
		NamespaceFingerprint: "fp", VolumeGeneration: "1", AttachEpoch: 1, GitWorkspaceID: "jfgw_1",
	}
	if !juicefsAttachmentIdentityMatches(a, a) {
		t.Fatal("an identical workspace attachment must match itself")
	}
	b := a
	b.GitWorkspaceID = "jfgw_2"
	if juicefsAttachmentIdentityMatches(a, b) {
		t.Fatal("a different workspace identity must not match")
	}
	c := a
	c.GitWorkspaceID = ""
	if juicefsAttachmentIdentityMatches(a, c) {
		t.Fatal("dropping the workspace identity must not match")
	}
}

// The attachment decoder rebuilds the struct field by field, so a field it
// does not list is dropped in silence. That is how the workspace declaration
// first reached the host as an empty string, and the attach went on refusing
// the very directory it was being told to create.
func TestJuiceFSAttachmentMetaDecodesTheWorkspaceDeclaration(t *testing.T) {
	var meta juicefsAttachmentMeta
	payload := []byte(`{"attachmentId":"vatt_git","volumeId":"vol_1","organizationId":"org_1","sandboxId":"sbx_1",` +
		`"mountPath":"/mnt/workspace","subpath":"workspaces/jfgw_1","mode":"rw","attachEpoch":1,` +
		`"volumeGeneration":1,"operationId":"jfop_1","gitWorkspaceId":"jfgw_1"}`)
	if err := json.Unmarshal(payload, &meta); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if meta.GitWorkspaceID != "jfgw_1" {
		t.Fatalf("workspace declaration was dropped by the decoder: %q", meta.GitWorkspaceID)
	}
	if meta.VolumeGeneration != "1" || meta.Subpath != "workspaces/jfgw_1" {
		t.Fatalf("decoder changed an unrelated field: %+v", meta)
	}
	var plain juicefsAttachmentMeta
	if err := json.Unmarshal([]byte(`{"attachmentId":"vatt_1","subpath":"data","mode":"rw"}`), &plain); err != nil {
		t.Fatalf("decode plain: %v", err)
	}
	if plain.GitWorkspaceID != "" {
		t.Fatalf("an ordinary attachment must carry no workspace declaration: %q", plain.GitWorkspaceID)
	}
}
