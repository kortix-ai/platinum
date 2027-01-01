package main

// What every command the agent runs inherits from the agent itself: signal
// dispositions and the login environment. exec, proc_start, the PTY and the
// legacy helpers all start children from the agent's own state, so both are
// fixed once, here, at startup.

import (
	"bufio"
	"log"
	"os"
	"os/signal"
	"os/user"
	"strings"
	"syscall"
)

// handleJobControlSignals makes the agent HANDLE SIGHUP and SIGINT instead of
// inheriting them ignored.
//
// pt-init starts the agent with `nohup invm-agent &`: nohup ignores SIGHUP, and
// `&` in a shell without job control ignores SIGINT. An ignored signal survives
// fork and exec, and Go keeps an inherited SIG_IGN for exactly these two, so
// every process the agent started had them ignored too: ^C in a terminal did
// nothing and `proc_signal INT` was a silent no-op (giga check
// process.deep.ctrl_c_and_sigint_interrupt, 2026-10-16).
//
// A HANDLED signal does not survive into a child: Go resets every signal it
// handles to the default in the child after fork, and exec(2) would anyway. So
// handling both here restores the default in every child, whatever the agent
// was started with, while the agent itself still outlives both. SIGQUIT needs
// nothing: Go always handles it, so children already get the default.
func handleJobControlSignals() {
	ch := make(chan os.Signal, 4)
	signal.Notify(ch, syscall.SIGHUP, syscall.SIGINT)
	go func() {
		for s := range ch {
			log.Printf("[invm-agent] ignoring %v: the agent must outlive it", s)
		}
	}()
}

// fixLoginEnv sets HOME, USER and LOGNAME from the passwd entry of the user the
// agent runs as, when the boot did not.
//
// The kernel starts init with HOME=/ and pt-init passes it on, while root's
// home is /root: `echo $HOME` printed "/", and `~`, `git config --global`,
// `pip install --user` and npm's cache all wrote to / (giga check
// exec.deep.home_is_users_home, 2026-10-16). Docker derives HOME from passwd
// when the image does not set it; this does the same. An image or create-time
// env that sets HOME, even to "/", is left alone.
func fixLoginEnv() {
	u, err := user.Current()
	if err != nil {
		return
	}
	if h := os.Getenv("HOME"); (h == "" || h == "/") && u.HomeDir != "" && u.HomeDir != "/" && !envFilesSet("HOME") {
		os.Setenv("HOME", u.HomeDir)
	}
	for _, k := range []string{"USER", "LOGNAME"} {
		if os.Getenv(k) == "" && u.Username != "" {
			os.Setenv(k, u.Username)
		}
	}
}

// bootEnvFiles are the KEY=VALUE files pt-init exports before starting the
// agent: the image's Config.Env, then the create-time env. A volume root's
// create-time env is in /run/pt/env instead (runenv.go), read first.
// /etc/pt-env, not /etc/environment: pt-init exports /etc/environment only when it
// seeded it from /etc/pt-env this boot; otherwise it is the image's own pam_env file,
// which is not the agent's env, so a HOME there must not stop fixLoginEnv.
var bootEnvFiles = []string{"/etc/pt-image-env", "/etc/pt-env"}

func envFilesSet(key string) bool {
	for _, p := range append([]string{runEnvFile()}, bootEnvFiles...) {
		if envFileSets(p, key) {
			return true
		}
	}
	return false
}

// envFileSets reports whether a KEY=VALUE env file assigns key.
func envFileSets(path, key string) bool {
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		line = strings.TrimSpace(strings.TrimPrefix(line, "export "))
		if strings.HasPrefix(line, key+"=") {
			return true
		}
	}
	return false
}
