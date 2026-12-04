package main

import (
	"os"
	"strings"
	"testing"
	"time"
)

func TestTemplateRestoreWarmBudget(t *testing.T) {
	for _, c := range []struct {
		env  string
		want time.Duration
	}{{"", 3 * time.Second}, {"0", 0}, {"-5", 0}, {"500", 500 * time.Millisecond}} {
		if c.env == "" {
			os.Unsetenv("PT_TEMPLATE_RESTORE_WARM_MS")
		} else {
			t.Setenv("PT_TEMPLATE_RESTORE_WARM_MS", c.env)
		}
		if got := templateRestoreWarmBudget(); got != c.want {
			t.Errorf("PT_TEMPLATE_RESTORE_WARM_MS=%q: budget %v, want %v", c.env, got, c.want)
		}
	}
}

func TestWarmSkipLabel(t *testing.T) {
	for _, c := range []struct {
		read int64
		skip string
		want string
	}{{1 << 20, "", "read"}, {0, "hot", "hot"}, {0, "memory tight", "memory_tight"}, {0, "", "none"}} {
		if got := warmSkipLabel(c.read, c.skip); got != c.want {
			t.Errorf("warmSkipLabel(%d, %q) = %q, want %q", c.read, c.skip, got, c.want)
		}
	}
}

// A restore warms a cold template image BEFORE CH starts faulting guest RAM from it: the warm
// call sits in restoreCloneFrom ahead of the --restore spawn, and the [perf] line reports it.
func TestRestoreCloneWarmsTheTemplateImageBeforeTheRestore(t *testing.T) {
	src, err := os.ReadFile("snapshot.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	fn := strings.Index(s, "func restoreCloneFrom(")
	if fn < 0 {
		t.Fatal("restoreCloneFrom not found")
	}
	body := s[fn:]
	if end := strings.Index(body[1:], "\nfunc "); end > 0 {
		body = body[:end+1]
	}
	warm := strings.Index(body, "warmStopSnapMemorySyncUntil(sandboxID, snapDir, templateRestoreWarmBudget(), nil)")
	spawn := strings.Index(body, `"--restore", "source_url=file://"`)
	if warm < 0 || spawn < 0 || warm > spawn {
		t.Fatalf("the template warm must come before the --restore spawn (warm at %d, spawn at %d)", warm, spawn)
	}
	if !strings.Contains(body, "warm=%dms(%s)") {
		t.Fatal("the [perf] restoreClone line must report the warm")
	}
}
