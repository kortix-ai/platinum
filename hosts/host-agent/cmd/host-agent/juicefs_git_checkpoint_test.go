package main

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// juicefsGitCheckpointTestRepo creates the same split metadata/worktree shape
// used by a JuiceFS Git workspace, without requiring a mounted JuiceFS client.
func juicefsGitCheckpointTestRepo(t *testing.T) (context.Context, string, string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is unavailable in this test environment")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	t.Cleanup(cancel)
	root := t.TempDir()
	gitDir, worktree := filepath.Join(root, "workspace.git"), filepath.Join(root, "worktree")
	if err := os.MkdirAll(worktree, 0o700); err != nil {
		t.Fatal(err)
	}
	init := exec.CommandContext(ctx, "git", "init", "--bare", "--initial-branch=workspace_safe", gitDir)
	init.Env = juicefsGitEnvironment(nil)
	if out, err := init.CombinedOutput(); err != nil {
		t.Fatalf("initialize workspace metadata: %v (%s)", err, out)
	}
	if _, err := juicefsGitRun(ctx, gitDir, worktree, nil, "config", "core.bare", "false"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "baseline.txt"), []byte("baseline\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitRun(ctx, gitDir, worktree, nil, "add", "-A"); err != nil {
		t.Fatal(err)
	}
	if _, err := juicefsGitRun(ctx, gitDir, worktree, nil, "-c", "user.name=platinum:test", "-c", "user.email=test@platinum.invalid", "-c", "commit.gpgSign=false", "commit", "-m", "baseline"); err != nil {
		t.Fatal(err)
	}
	return ctx, gitDir, worktree
}

func juicefsGitCommitPreparedCheckpoint(t *testing.T, ctx context.Context, gitDir, worktree string) (string, string) {
	t.Helper()
	indexEnv, stagedTree, cleanup, err := juicefsGitPrepareCheckpointIndex(ctx, gitDir, worktree)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()
	if _, err := juicefsGitRun(ctx, gitDir, worktree, indexEnv, "-c", "user.name=platinum:test", "-c", "user.email=test@platinum.invalid", "-c", "commit.gpgSign=false", "commit", "--allow-empty", "-m", "checkpoint"); err != nil {
		t.Fatal(err)
	}
	head, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	tree, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD^{tree}")
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(tree)) != stagedTree {
		t.Fatalf("commit tree differs from validated private index: commit=%q staged=%q", strings.TrimSpace(string(tree)), stagedTree)
	}
	return strings.TrimSpace(string(head)), stagedTree
}

func TestJuiceFSGitCheckpointPrivateIndexRespectsIgnoredFilesAndSymlinks(t *testing.T) {
	ctx, gitDir, worktree := juicefsGitCheckpointTestRepo(t)
	t.Setenv("PT_JUICEFS_GIT_MAX_FILE_BYTES", "16")
	if err := os.WriteFile(filepath.Join(worktree, ".gitignore"), []byte("generated/\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "tracked.txt"), []byte("tracked\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(worktree, "generated"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "generated", "build-output.bin"), []byte(strings.Repeat("x", 128)), 0o600); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside-large-file")
	if err := os.WriteFile(outside, []byte(strings.Repeat("y", 128)), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(worktree, "linked-outside")); err != nil {
		t.Fatal(err)
	}
	_, tree := juicefsGitCommitPreparedCheckpoint(t, ctx, gitDir, worktree)
	if tree == "" {
		t.Fatal("normal checkpoint did not produce a tree")
	}
	paths, err := juicefsGitRun(ctx, gitDir, worktree, nil, "ls-tree", "-r", "--name-only", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	got := string(paths)
	if strings.Contains(got, "generated/build-output.bin") || !strings.Contains(got, "tracked.txt") || !strings.Contains(got, "linked-outside") {
		t.Fatalf("checkpoint did not respect staged ignore/symlink policy: %q", got)
	}
	mode, err := juicefsGitRun(ctx, gitDir, worktree, nil, "ls-tree", "HEAD", "linked-outside")
	if err != nil || !strings.HasPrefix(string(mode), "120000 blob ") {
		t.Fatalf("symlink was not committed as a symlink blob: %q err=%v", mode, err)
	}
}

func TestJuiceFSGitCheckpointRejectsOversizedStagedBlobWithoutMovingHead(t *testing.T) {
	ctx, gitDir, worktree := juicefsGitCheckpointTestRepo(t)
	t.Setenv("PT_JUICEFS_GIT_MAX_FILE_BYTES", "16")
	before, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "too-large.txt"), []byte(strings.Repeat("x", 17)), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, cleanup, err := juicefsGitPrepareCheckpointIndex(ctx, gitDir, worktree); err == nil {
		cleanup()
		t.Fatal("oversized staged regular blob was accepted")
	}
	after, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD")
	if err != nil || strings.TrimSpace(string(after)) != strings.TrimSpace(string(before)) {
		t.Fatalf("failed validation moved a workspace ref: before=%q after=%q err=%v", before, after, err)
	}
}

func TestJuiceFSGitCheckpointCommitsValidatedPrivateIndexAfterGuestMutation(t *testing.T) {
	ctx, gitDir, worktree := juicefsGitCheckpointTestRepo(t)
	t.Setenv("PT_JUICEFS_GIT_MAX_FILE_BYTES", "16")
	path := filepath.Join(worktree, "race.txt")
	const staged = "small\n"
	if err := os.WriteFile(path, []byte(staged), 0o600); err != nil {
		t.Fatal(err)
	}
	previousHook := juicefsGitCheckpointAfterStage
	var hookErr error
	juicefsGitCheckpointAfterStage = func() {
		hookErr = os.WriteFile(path, []byte(strings.Repeat("grown", 16)), 0o600)
	}
	t.Cleanup(func() { juicefsGitCheckpointAfterStage = previousHook })
	juicefsGitCommitPreparedCheckpoint(t, ctx, gitDir, worktree)
	if hookErr != nil {
		t.Fatal(hookErr)
	}
	committed, err := juicefsGitRun(ctx, gitDir, worktree, nil, "show", "HEAD:race.txt")
	if err != nil || string(committed) != staged {
		t.Fatalf("checkpoint re-read a guest mutation instead of committing its validated index: got=%q err=%v", committed, err)
	}
	guest, err := os.ReadFile(path)
	if err != nil || string(guest) == staged {
		t.Fatalf("mutation hook did not leave a distinct guest file: got=%q err=%v", guest, err)
	}
}

func TestJuiceFSGitCheckpointRejectedPushRestoresLocalBranchAndIndex(t *testing.T) {
	for _, outcome := range []string{"force_with_lease_conflict", "confirmed_no_effect"} {
		t.Run(outcome, func(t *testing.T) {
			ctx, gitDir, worktree := juicefsGitCheckpointTestRepo(t)
			durableHead, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD")
			if err != nil {
				t.Fatal(err)
			}
			durableHead = []byte(strings.TrimSpace(string(durableHead)))
			durableTree, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD^{tree}")
			if err != nil {
				t.Fatal(err)
			}
			pendingPath := filepath.Join(worktree, "pending.txt")
			if err := os.WriteFile(pendingPath, []byte("guest checkpoint change\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			bare := filepath.Join(t.TempDir(), "canonical.git")
			init := exec.CommandContext(ctx, "git", "init", "--bare", "--initial-branch=main", bare)
			init.Env = juicefsGitEnvironment(nil)
			if out, err := init.CombinedOutput(); err != nil {
				t.Fatalf("initialize canonical repository: %v (%s)", err, out)
			}
			pushEnv := []string{"GIT_CONFIG_COUNT=2", "GIT_CONFIG_KEY_0=remote.platinum.url", "GIT_CONFIG_VALUE_0=" + bare, "GIT_CONFIG_KEY_1=protocol.file.allow", "GIT_CONFIG_VALUE_1=always"}
			if _, err := juicefsGitRun(ctx, gitDir, worktree, pushEnv, "push", "platinum", "HEAD:refs/heads/workspace_safe"); err != nil {
				t.Fatalf("seed canonical durable head: %v", err)
			}
			attemptedHead, _ := juicefsGitCommitPreparedCheckpoint(t, ctx, gitDir, worktree)
			if attemptedHead == string(durableHead) {
				t.Fatal("private-index checkpoint did not advance the local branch for rollback coverage")
			}
			wantOutcome := juicefsGitAtomicPushNoEffect
			if outcome == "force_with_lease_conflict" {
				// An un-attributed branch update is enough to make the lease fail:
				// the operation ref stays absent, so the classifier must return an
				// ordinary conflict rather than falsely claiming this checkpoint.
				if _, err := juicefsGitRun(ctx, gitDir, worktree, pushEnv, "push", "platinum", "HEAD:refs/heads/workspace_safe"); err != nil {
					t.Fatalf("seed concurrent canonical branch update: %v", err)
				}
				wantOutcome = juicefsGitAtomicPushConflicted
			}
			if _, _, gotOutcome, err := juicefsGitClassifyAtomicPushFailure(ctx, bare, "checkpoints", "checkpoint_safe", "op_safe", "refs/heads/workspace_safe", string(durableHead), attemptedHead); err != nil || gotOutcome != wantOutcome {
				t.Fatalf("%s post-push state was not classified before rollback: outcome=%q want=%q err=%v", outcome, gotOutcome, wantOutcome, err)
			}
			state := juicefsGitWorkspace{Branch: "workspace_safe", HeadCommit: string(durableHead)}
			if err := juicefsGitRollbackRejectedCheckpoint(ctx, gitDir, worktree, state, attemptedHead); err != nil {
				t.Fatalf("%s rollback failed: %v", outcome, err)
			}
			head, err := juicefsGitRun(ctx, gitDir, worktree, nil, "rev-parse", "HEAD")
			if err != nil || strings.TrimSpace(string(head)) != string(durableHead) {
				t.Fatalf("%s rollback left local branch advanced: head=%q durable=%q err=%v", outcome, head, durableHead, err)
			}
			indexTree, err := juicefsGitRun(ctx, gitDir, worktree, nil, "write-tree")
			if err != nil || strings.TrimSpace(string(indexTree)) != strings.TrimSpace(string(durableTree)) {
				t.Fatalf("%s rollback left index at the rejected commit: index=%q durable=%q err=%v", outcome, indexTree, durableTree, err)
			}
			guest, err := os.ReadFile(pendingPath)
			if err != nil || string(guest) != "guest checkpoint change\n" {
				t.Fatalf("%s rollback modified guest worktree: guest=%q err=%v", outcome, guest, err)
			}
			status, err := juicefsGitRun(ctx, gitDir, worktree, nil, "status", "--porcelain=v1")
			if err != nil || !strings.Contains(string(status), "?? pending.txt") {
				t.Fatalf("%s rollback did not leave retryable guest changes visible: status=%q err=%v", outcome, status, err)
			}
			// A retry stages from the restored durable head and can make a fresh
			// checkpoint rather than inheriting the rejected local branch.
			retryHead, _ := juicefsGitCommitPreparedCheckpoint(t, ctx, gitDir, worktree)
			if retryHead == string(durableHead) {
				t.Fatalf("%s rollback left a retry unable to produce a checkpoint", outcome)
			}
		})
	}
}

// Every git process here runs against the shared JuiceFS mount, so none of
// them may be launched without a bound. An unbounded exec parks a root `git`
// in uninterruptible sleep when the FUSE client wedges, and each redispatch of
// the same operation parks another.
func TestJuiceFSGitSharedMountCommandsAreBounded(t *testing.T) {
	body := srcOf(t, "juicefs_git.go")
	for _, call := range []string{
		"juicefsGitOpenBare(context.Background()",
		"juicefsGitEnsureBare(context.Background()",
		"juicefsGitFindOperationCommit(context.Background()",
	} {
		if strings.Contains(body, call) {
			t.Fatalf("a shared-mount Git call is still unbounded: %s", call)
		}
	}
	// Only the bounded constructor may build a git process.
	if strings.Count(body, `exec.CommandContext(ctx, "git"`) != 1 || !strings.Contains(body, "cmd.WaitDelay = juicefsGitWaitDelay") {
		t.Fatal("a git process is constructed outside the bounded constructor")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := juicefsGitBoundedCommand(ctx, "--version")
	if cmd.WaitDelay <= 0 {
		t.Fatal("a bounded git command can still block after its context expires")
	}
}

// A bound that expired leaves the effect unknown; a bound that was merely
// cancelled after an ordinary failure must not fence the operation.
func TestJuiceFSGitExpiredSharedMountBoundStaysFenced(t *testing.T) {
	failure := errors.New("canonical Git project is absent")

	expired, cancelExpired := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
	cancelExpired()
	fenced := juicefsGitSharedFSUncertain(expired, "canonical Git project preparation", failure)
	if !juicefsIsPostEffectUncertain(fenced) {
		t.Fatalf("an expired shared-mount bound was reported as a definite failure: %v", fenced)
	}

	cancelled, cancelNow := context.WithTimeout(context.Background(), time.Minute)
	cancelNow()
	if got := juicefsGitSharedFSUncertain(cancelled, "canonical Git project preparation", failure); !errors.Is(got, failure) || juicefsIsPostEffectUncertain(got) {
		t.Fatalf("an ordinary failure was fenced as uncertain: %v", got)
	}

	live, cancelLive := context.WithTimeout(context.Background(), time.Minute)
	defer cancelLive()
	if got := juicefsGitSharedFSUncertain(live, "canonical Git project preparation", nil); got != nil {
		t.Fatalf("a successful call was turned into an error: %v", got)
	}
}
