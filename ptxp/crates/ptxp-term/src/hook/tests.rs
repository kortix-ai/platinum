//! These tests write rc files. They must only ever write a fixture HOME: an
//! earlier TS version followed os.homedir() and edited the real ~/.zshrc.
//! Every call here takes the fixture explicitly (`*_in`, `set_enabled_at`).

use super::*;
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

fn fixture() -> tempfile::TempDir {
    tempfile::Builder::new().prefix("ptxp-hook-").tempdir().unwrap()
}

/// The real home from the passwd database (not $HOME, which a test may change).
fn real_home() -> PathBuf {
    // SAFETY: getpwuid returns a pointer into static storage or null.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        assert!(!pw.is_null());
        PathBuf::from(std::ffi::CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned())
    }
}

#[test]
fn never_touches_the_real_home() {
    let real = real_home();
    let snap = |p: &Path| fs::read(p).ok();
    let before: Vec<_> = [".zshrc", ".bashrc", ".config/platinum/hook-off"].iter().map(|f| snap(&real.join(f))).collect();
    let h = fixture();
    install_in(h.path(), "/bin/bash").unwrap();
    set_enabled_at(&off_in(h.path()), false).unwrap();
    set_enabled_at(&off_in(h.path()), true).unwrap();
    uninstall_in(h.path(), "/bin/bash").unwrap();
    let _ = state_in(h.path(), "/bin/bash");
    let after: Vec<_> = [".zshrc", ".bashrc", ".config/platinum/hook-off"].iter().map(|f| snap(&real.join(f))).collect();
    assert_eq!(before, after);
    assert_ne!(real, h.path());
}

#[test]
fn installs_once_at_the_top_and_uninstalls_cleanly() {
    let h = fixture();
    let rc = h.path().join(".zshrc");
    let orig = "export PATH=\"/opt/homebrew/bin:$PATH\"\nalias ll=\"ls -la\"\n";
    fs::write(&rc, orig).unwrap();
    assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::Absent);
    assert_eq!(install_in(h.path(), "/bin/zsh").unwrap(), vec![rc.clone()]);
    let once = fs::read_to_string(&rc).unwrap();
    install_in(h.path(), "/bin/zsh").unwrap();
    let text = fs::read_to_string(&rc).unwrap();
    assert_eq!(once, text, "re-install changes nothing");
    assert_eq!(text.matches(BEGIN).count(), 1);
    assert!(text.starts_with(BEGIN), "before the user's init: a window going to the box skips it");
    assert!(text.ends_with(orig));
    assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::On);
    set_enabled_at(&off_in(h.path()), false).unwrap();
    assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::Off);
    // Installing again turns it back on.
    install_in(h.path(), "/bin/zsh").unwrap();
    assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::On);
    assert_eq!(uninstall_in(h.path(), "/bin/zsh").unwrap(), vec![rc.clone()]);
    assert_eq!(fs::read_to_string(&rc).unwrap(), orig, "uninstall restores the file exactly");
    assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::Absent);
    assert!(uninstall_in(h.path(), "/bin/zsh").unwrap().is_empty());
}

#[test]
fn an_old_block_in_the_middle_moves_to_the_top() {
    let h = fixture();
    let rc = h.path().join(".zshrc");
    fs::write(&rc, format!("a=1\n\n{BEGIN}\nold stuff\n{END}\nexport PATH=/x:$PATH\n")).unwrap();
    install_in(h.path(), "/bin/zsh").unwrap();
    let t = fs::read_to_string(&rc).unwrap();
    assert!(!t.contains("old stuff"));
    assert!(t.starts_with(BEGIN) && t.ends_with(&format!("{END}\n\na=1\nexport PATH=/x:$PATH\n")), "{t}");
    assert_eq!(t.matches(BEGIN).count(), 1);
}

#[test]
fn a_missing_rc_file_gets_just_the_block() {
    let h = fixture();
    install_in(h.path(), "").unwrap();
    let t = fs::read_to_string(h.path().join(".zshrc")).unwrap();
    assert!(t.starts_with(BEGIN));
    assert!(!h.path().join(".bashrc").exists());
    uninstall_in(h.path(), "").unwrap();
    assert_eq!(fs::read_to_string(h.path().join(".zshrc")).unwrap(), "");
}

#[test]
fn bash_gets_its_own_block() {
    let h = fixture();
    let files = install_in(h.path(), "/opt/homebrew/bin/bash").unwrap();
    assert_eq!(files.len(), 2);
    let b = fs::read_to_string(h.path().join(".bashrc")).unwrap();
    assert!(b.contains("$- == *i*") && !b.contains("-o interactive"));
    assert_eq!(rc_files(h.path(), "/bin/zsh").len(), 1);
}

#[test]
fn strip_cases() {
    let blk = block(Shell::Zsh, None);
    assert_eq!(strip("a\n"), "a\n");
    assert_eq!(strip(&format!("a\n\n{blk}\n")), "a\n");
    assert_eq!(strip(&format!("a\n{blk}\nb\n")), "a\nb\n");
    assert_eq!(strip(&format!("{blk}\nb\n")), "b\n");
    assert_eq!(strip(&format!("a\n\n{blk}\n\n{blk}\n")), "a\n");
    assert_eq!(strip(&blk), "");
    assert_eq!(strip(&format!("{blk}\n\nb\n")), "b\n");
    let abs = block(Shell::Zsh, Some(Path::new("/opt/x y/ptxp")));
    assert!(abs.contains("__ptxp='/opt/x y/ptxp'"));
    assert!(!block(Shell::Zsh, Some(Path::new("/a'b"))).contains("/a'b"), "never a quote it cannot hold");
    // A half block (no end marker) is kept as it is.
    let half = format!("a\n{BEGIN}\nb\n");
    assert_eq!(strip(&half), half);
}

#[test]
fn follows_a_dotfiles_symlink() {
    let h = fixture();
    let dots = h.path().join("dotfiles");
    fs::create_dir(&dots).unwrap();
    fs::write(dots.join("zshrc"), "x=1\n").unwrap();
    fs::set_permissions(dots.join("zshrc"), fs::Permissions::from_mode(0o640)).unwrap();
    std::os::unix::fs::symlink(dots.join("zshrc"), h.path().join(".zshrc")).unwrap();
    install_in(h.path(), "").unwrap();
    assert!(fs::symlink_metadata(h.path().join(".zshrc")).unwrap().file_type().is_symlink());
    assert!(fs::read_to_string(dots.join("zshrc")).unwrap().contains(BEGIN));
    assert_eq!(fs::metadata(dots.join("zshrc")).unwrap().permissions().mode() & 0o777, 0o640);
    uninstall_in(h.path(), "").unwrap();
    assert_eq!(fs::read_to_string(dots.join("zshrc")).unwrap(), "x=1\n");
    // No temp files left behind.
    assert_eq!(fs::read_dir(&dots).unwrap().count(), 1);
}

#[test]
fn set_enabled_is_idempotent() {
    let h = fixture();
    let off = off_in(h.path());
    set_enabled_at(&off, true).unwrap();
    set_enabled_at(&off, false).unwrap();
    set_enabled_at(&off, false).unwrap();
    assert!(off.exists());
    set_enabled_at(&off, true).unwrap();
    set_enabled_at(&off, true).unwrap();
    assert!(!off.exists());
}

fn have(sh: &str) -> bool {
    Command::new(sh).arg("-c").arg("true").output().is_ok_and(|o| o.status.success())
}

#[test]
fn the_blocks_are_valid_shell() {
    for (sh, shell) in [("zsh", Shell::Zsh), ("bash", Shell::Bash)] {
        if !have(sh) {
            continue;
        }
        let o = Command::new(sh).arg("-n").arg("-c").arg(block(shell, Some(Path::new("/usr/local/bin/ptxp")))).output().unwrap();
        assert!(o.status.success(), "{sh}: {}", String::from_utf8_lossy(&o.stderr));
    }
}

/// A fake `ptxp` that records each run (and its PT_INSIDE) and exits `code`.
fn fake_ptxp(home: &Path, code: i32) -> PathBuf {
    let bin = home.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let p = bin.join("ptxp");
    fs::write(&p, format!("#!/bin/sh\necho \"ran $* inside=$PT_INSIDE\" >> \"$HOME/ran\"\nexit {code}\n")).unwrap();
    fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
    bin
}

fn runs(home: &Path) -> Vec<String> {
    fs::read_to_string(home.join("ran")).unwrap_or_default().lines().map(String::from).collect()
}

/// `cmd` on a fresh pty (a terminal: the hook's `-t 0 && -t 1` hold), with
/// only `env`; everything it printed.
fn in_pty(cmd: &[&str], env: &[(&str, &str)]) -> String {
    use std::os::fd::FromRawFd;
    use std::os::unix::process::CommandExt;
    let (mut master, mut slave) = (0, 0);
    // SAFETY: two fds out; null name/termios/winsize are allowed.
    assert_eq!(unsafe { libc::openpty(&mut master, &mut slave, std::ptr::null_mut(), std::ptr::null_mut(), std::ptr::null_mut()) }, 0);
    let fd = |f: i32| unsafe { Stdio::from(std::fs::File::from_raw_fd(libc::dup(f))) };
    let mut c = Command::new(cmd[0]);
    c.args(&cmd[1..]).env_clear().envs(env.iter().copied()).stdin(fd(slave)).stdout(fd(slave)).stderr(fd(slave));
    // SAFETY: async-signal-safe calls only.
    unsafe {
        c.pre_exec(|| {
            libc::setsid();
            libc::ioctl(0, libc::TIOCSCTTY as _, 0);
            Ok(())
        });
    }
    let mut child = c.spawn().unwrap();
    unsafe { libc::close(slave) };
    let mut out = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut buf = [0u8; 4096];
    while Instant::now() < deadline {
        let mut p = libc::pollfd { fd: master, events: libc::POLLIN, revents: 0 };
        // SAFETY: one valid pollfd / buffer.
        if unsafe { libc::poll(&mut p, 1, 100) } > 0 {
            let n = unsafe { libc::read(master, buf.as_mut_ptr().cast(), buf.len()) };
            if n <= 0 {
                break;
            }
            out.extend_from_slice(&buf[..n as usize]);
        } else if child.try_wait().unwrap().is_some() {
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    unsafe { libc::close(master) };
    String::from_utf8_lossy(&out).into_owned()
}

fn shell_env<'a>(home: &'a str, path: &'a str) -> Vec<(&'a str, &'a str)> {
    vec![("HOME", home), ("PATH", path), ("SHLVL", "0"), ("TERM", "xterm-256color")]
}

#[test]
fn a_failing_attach_falls_through_to_the_local_shell() {
    for (sh, shell_var) in [("zsh", "/bin/zsh"), ("bash", "/bin/bash")] {
        if !have(sh) {
            continue;
        }
        let h = fixture();
        install_in(h.path(), shell_var).unwrap();
        let bin = fake_ptxp(h.path(), 1);
        let home = h.path().to_str().unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let out = in_pty(&[sh, "-i", "-c", "echo still-local"], &shell_env(home, &path));
        assert!(out.contains("still-local"), "{sh}: {out}");
        assert!(out.contains("ptxp: staying local"), "{sh}: {out}");
        let r = runs(h.path());
        assert!(r.len() == 1 && r[0].starts_with("ran attach --from-hook --cwd /") && r[0].ends_with(" inside=1"), "{sh}: {r:?}");
    }
}

#[test]
fn leaving_the_box_gives_back_the_local_shell() {
    for (sh, shell_var) in [("zsh", "/bin/zsh"), ("bash", "/bin/bash")] {
        if !have(sh) {
            continue;
        }
        let h = fixture();
        install_in(h.path(), shell_var).unwrap();
        let bin = fake_ptxp(h.path(), 0);
        let home = h.path().to_str().unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let out = in_pty(&[sh, "-i", "-c", "echo still-local"], &shell_env(home, &path));
        // The window stays: the box session ended, this computer's shell carries on.
        assert!(out.contains("back on this computer") && out.contains("still-local"), "{sh}: {out}");
        assert!(out.find("back on this computer") < out.find("still-local"), "{sh}: {out}");
        assert_eq!(runs(h.path()).len(), 1, "{sh}");
    }
}

#[test]
fn it_skips_where_it_must() {
    if !have("zsh") {
        return;
    }
    let h = fixture();
    install_in(h.path(), "/bin/zsh").unwrap();
    let bin = fake_ptxp(h.path(), 0);
    let home = h.path().to_str().unwrap();
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let base = shell_env(home, &path);
    let skips: &[(&str, &str)] = &[
        ("PT_LOCAL", "1"),
        ("PT_INSIDE", "1"),
        ("SSH_CONNECTION", "1.2.3.4 5 6.7.8.9 22"),
        ("TMUX", "/tmp/tmux-1/default,1,0"),
        ("STY", "1.x"),
        ("CLAUDECODE", "1"),
        ("CODEX_SANDBOX", "seatbelt"),
        ("INSIDE_EMACS", "29"),
        ("TERMINAL_EMULATOR", "JetBrains-JediTerm"),
        ("TERM_PROGRAM", "vscode"),
        ("NVIM", "/tmp/nvim.sock"),
        ("ZED_TERM", "true"),
        ("SHLVL", "2"),
        ("TERM", "dumb"),
    ];
    for (k, v) in skips {
        let mut env: Vec<_> = base.iter().filter(|(bk, _)| bk != k).copied().collect();
        env.push((k, v));
        let out = in_pty(&["zsh", "-i", "-c", "echo still-local"], &env);
        assert!(out.contains("still-local"), "{k}: {out}");
    }
    // hook-off.
    set_enabled_at(&off_in(h.path()), false).unwrap();
    assert!(in_pty(&["zsh", "-i", "-c", "echo still-local"], &base).contains("still-local"));
    assert!(runs(h.path()).is_empty(), "{:?}", runs(h.path()));
    set_enabled_at(&off_in(h.path()), true).unwrap();
    // No terminal (`zsh -i -c env` from an app reading the login environment).
    let o = Command::new("zsh").args(["-i", "-c", "echo still-local"]).env_clear().envs(base.iter().copied()).stdin(Stdio::null()).output().unwrap();
    assert!(String::from_utf8_lossy(&o.stdout).contains("still-local"));
    assert!(runs(h.path()).is_empty(), "{:?}", runs(h.path()));
}

#[test]
fn sourcing_the_rc_again_does_not_attach() {
    if !have("zsh") {
        return;
    }
    let h = fixture();
    install_in(h.path(), "/bin/zsh").unwrap();
    let bin = fake_ptxp(h.path(), 1);
    let home = h.path().to_str().unwrap();
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let out = in_pty(&["zsh", "-i", "-c", "source ~/.zshrc; echo still-local"], &shell_env(home, &path));
    assert!(out.contains("still-local"), "{out}");
    assert_eq!(runs(h.path()).len(), 1);
}

#[test]
fn no_ptxp_is_silent_and_local_bin_is_found() {
    if !have("zsh") {
        return;
    }
    let h = fixture();
    install_in(h.path(), "/bin/zsh").unwrap();
    let home = h.path().to_str().unwrap();
    let out = in_pty(&["zsh", "-i", "-c", "echo still-local"], &shell_env(home, "/usr/bin:/bin"));
    assert!(out.contains("still-local") && !out.contains("staying local"), "{out}");
    // Not on PATH, but where the installer puts it.
    let bin = fake_ptxp(h.path(), 1);
    fs::create_dir_all(h.path().join(".local")).unwrap();
    fs::rename(&bin, h.path().join(".local/bin")).unwrap();
    let out = in_pty(&["zsh", "-i", "-c", "echo still-local"], &shell_env(home, "/usr/bin:/bin"));
    assert!(out.contains("still-local") && out.contains("staying local"), "{out}");
    assert_eq!(runs(h.path()).len(), 1);
}

/// The block is at the top: a window goes to the box before the user's own
/// init below it runs (oh-my-zsh, nvm, compinit: here a 5 s stand-in), and
/// that init runs only once the box session is over and the shell is local.
#[test]
fn a_window_goes_to_the_box_before_the_local_init() {
    if !have("zsh") {
        return;
    }
    let h = fixture();
    fs::write(h.path().join(".zshrc"), "sleep 5  # a heavy local init\necho LOCAL-INIT-RAN\n").unwrap();
    install_in(h.path(), "/bin/zsh").unwrap();
    let bin = fake_ptxp(h.path(), 0);
    let home = h.path().to_str().unwrap();
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let out = in_pty(&["zsh", "-i", "-c", "true"], &shell_env(home, &path));
    let (back, init) = (out.find("back on this computer"), out.find("LOCAL-INIT-RAN"));
    assert!(back.is_some() && init.is_some() && back < init, "the local init ran before the box session: {out}");
    assert_eq!(runs(h.path()).len(), 1);
}

/// The block an older build appended at the END of ~/.zshrc (the author's
/// Mac has exactly this: no `--cwd`, no absolute path), after the user's init.
const OLD_BUILD_BLOCK: &str = r#"# >>> platinum experience >>>
# New terminal windows open on your Platinum box. Local shell: PT_LOCAL=1, or `ptxp hook off`.
if [[ -o interactive && -t 0 && -t 1 && -z "$__PTXP_HOOK" && -z "$PT_LOCAL" && -z "$PT_INSIDE" \
      && -z "$SSH_CONNECTION$SSH_CLIENT$SSH_TTY" && -z "$TMUX$STY" && -z "$CLAUDECODE$CODEX_SANDBOX" \
      && -z "$INSIDE_EMACS$TERMINAL_EMULATOR$NVIM$VIM_TERMINAL$ZED_TERM" && "$TERM_PROGRAM" != "vscode" \
      && "$TERM" != "dumb" && "${SHLVL:-1}" -le 1 && ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/platinum/hook-off" ]]; then
  __PTXP_HOOK=1
  __ptxp="$HOME/.local/bin/ptxp"
  command -v ptxp >/dev/null 2>&1 && __ptxp=ptxp
  if [[ "$__ptxp" == ptxp || -x "$__ptxp" ]]; then
    if PT_INSIDE=1 "$__ptxp" attach --from-hook; then exit; fi
    printf '\033[2mptxp: staying local\033[0m\n'
  fi
  unset __ptxp
fi
# <<< platinum experience <<<
"#;

/// A user's init with its own marked blocks (which must stay byte for
/// byte), then a blank line and the old build's block at the very end.
fn users_rc_with_old_block_at_the_end() -> (String, String) {
    let users = "# >>> mac-awake >>>\nalias awake='caffeinate -dimsu'\n# <<< mac-awake <<<\n\n# >>> terminal file nav (fzf/fd/bat/eza/zoxide) >>>\nexport FZF_DEFAULT_COMMAND='fd --type f'\n# <<< terminal file nav <<<\nexport AGENT_BROWSER_IDLE_TIMEOUT_MS=600000\n";
    (users.to_string(), format!("{users}\n{OLD_BUILD_BLOCK}"))
}

#[test]
fn an_old_builds_block_at_the_end_is_replaced_by_one_at_the_top() {
    let h = fixture();
    let rc = h.path().join(".zshrc");
    let (users, with_old) = users_rc_with_old_block_at_the_end();
    fs::write(&rc, &with_old).unwrap();
    assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::On, "the old block counts as installed");
    install_in(h.path(), "/bin/zsh").unwrap();
    let t = fs::read_to_string(&rc).unwrap();
    assert_eq!(t.matches(BEGIN).count(), 1, "{t}");
    assert!(t.starts_with(BEGIN), "{t}");
    assert!(t.contains("attach --from-hook --cwd \"$PWD\""), "the current block, not the old one");
    assert!(!t.contains("attach --from-hook; then"), "the old block is gone");
    assert_eq!(t, format!("{}\n\n{users}", block(Shell::Zsh, None)), "the user's text (and their own marked blocks) byte for byte");
    // Again: nothing changes. Uninstall: exactly the user's text.
    install_in(h.path(), "/bin/zsh").unwrap();
    assert_eq!(fs::read_to_string(&rc).unwrap(), t);
    uninstall_in(h.path(), "/bin/zsh").unwrap();
    assert_eq!(fs::read_to_string(&rc).unwrap(), users);
}

/// Why the end was wrong: anything in the user's init that stops it (here
/// an early `return`, as a guard or an `exec tmux` would) kept the old
/// block from ever firing. Replaced at the top, it fires.
#[test]
fn the_replaced_block_fires_where_the_old_one_never_did() {
    if !have("zsh") {
        return;
    }
    let h = fixture();
    let rc = h.path().join(".zshrc");
    let (users, _) = users_rc_with_old_block_at_the_end();
    fs::write(&rc, format!("{users}[[ -n \"$NO_SUCH_VAR\" ]] || return 0\n\n{OLD_BUILD_BLOCK}")).unwrap();
    let bin = fake_ptxp(h.path(), 1);
    let home = h.path().to_str().unwrap();
    let path = format!("{}:/usr/bin:/bin", bin.display());
    let out = in_pty(&["zsh", "-i", "-c", "echo still-local"], &shell_env(home, &path));
    assert!(out.contains("still-local"), "{out}");
    assert!(runs(h.path()).is_empty(), "the old block at the end never ran: {:?}", runs(h.path()));
    install_in(h.path(), "/bin/zsh").unwrap();
    let out = in_pty(&["zsh", "-i", "-c", "echo still-local"], &shell_env(home, &path));
    assert!(out.contains("still-local") && out.contains("staying local"), "a failing attach still falls through: {out}");
    let r = runs(h.path());
    assert!(r.len() == 1 && r[0].starts_with("ran attach --from-hook --cwd /"), "{r:?}");
}

#[test]
fn every_marker_an_older_build_used_is_replaced() {
    for (b, e) in LEGACY_MARKERS {
        let h = fixture();
        let rc = h.path().join(".zshrc");
        fs::write(&rc, format!("x=1\n{b}\nold\n{e}\ny=2\n")).unwrap();
        assert_eq!(state_in(h.path(), "/bin/zsh"), HookState::On, "{b}");
        install_in(h.path(), "/bin/zsh").unwrap();
        let t = fs::read_to_string(&rc).unwrap();
        assert!(!t.contains("\nold\n") && t.starts_with(BEGIN) && t.ends_with("x=1\ny=2\n"), "{b}: {t}");
        uninstall_in(h.path(), "/bin/zsh").unwrap();
        assert_eq!(fs::read_to_string(&rc).unwrap(), "x=1\ny=2\n", "{b}");
    }
    // Two old blocks of different builds: both go.
    let s = strip(&format!("a\n{}\n{BEGIN}\n1\n{END}\nb\n# >>> ptxp >>>\n2\n# <<< ptxp <<<\n", LEGACY_MARKERS[3].0.to_string() + "\nz\n" + LEGACY_MARKERS[3].1));
    assert_eq!(s, "a\nb\n");
}

#[test]
fn zdotdir_gets_the_block_and_a_stale_one_in_home_goes() {
    let h = fixture();
    let z = h.path().join(".config/zsh");
    fs::create_dir_all(&z).unwrap();
    fs::write(h.path().join(".zshrc"), format!("plain=1\n\n{OLD_BUILD_BLOCK}")).unwrap();
    fs::write(z.join(".zshrc"), "zd=1\n").unwrap();
    let files = install_in_zdotdir(h.path(), "/bin/zsh", Some(&z)).unwrap();
    assert_eq!(files, [z.join(".zshrc")]);
    assert!(fs::read_to_string(z.join(".zshrc")).unwrap().starts_with(BEGIN));
    assert_eq!(fs::read_to_string(h.path().join(".zshrc")).unwrap(), "plain=1\n", "a block zsh no longer reads is removed");
    if have("zsh") {
        let bin = fake_ptxp(h.path(), 1);
        let home = h.path().to_str().unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let mut env = shell_env(home, &path);
        let zs = z.to_str().unwrap();
        env.push(("ZDOTDIR", zs));
        let out = in_pty(&["zsh", "-i", "-c", "echo still-local"], &env);
        assert!(out.contains("still-local") && runs(h.path()).len() == 1, "{out}");
    }
}

#[test]
fn zdotdir_from_the_environment_or_zshenv() {
    let h = fixture();
    let home = h.path();
    let hs = home.to_str().unwrap();
    assert_eq!(zdotdir(home, None, None), None);
    assert_eq!(zdotdir(home, Some("/opt/zsh"), None), Some(PathBuf::from("/opt/zsh")));
    fs::write(home.join(".zshenv"), "# mine\nexport ZDOTDIR=\"$HOME/.config/zsh\"  # xdg\n").unwrap();
    assert_eq!(zdotdir(home, None, None), Some(home.join(".config/zsh")));
    fs::write(home.join(".zshenv"), "ZDOTDIR=${XDG_CONFIG_HOME:-$HOME/.config}/zsh\n").unwrap();
    assert_eq!(zdotdir(home, None, None), Some(home.join(".config/zsh")));
    assert_eq!(zdotdir(home, None, Some("/x/cfg")), Some(PathBuf::from("/x/cfg/zsh")));
    fs::write(home.join(".zshenv"), "ZDOTDIR=$SOMETHING_ELSE/zsh\n").unwrap();
    assert_eq!(zdotdir(home, None, None), None, "what it cannot expand it does not guess");
    fs::write(home.join(".zshenv"), "ZDOTDIR=~/dots; export ZDOTDIR\n").unwrap();
    assert_eq!(zdotdir(home, None, None), Some(PathBuf::from(format!("{hs}/dots"))));
}

#[test]
fn a_bash_login_profile_gets_the_block_only_when_it_exists() {
    let h = fixture();
    let files = install_in(h.path(), "/bin/bash").unwrap();
    assert_eq!(files.len(), 2);
    assert!(!h.path().join(".bash_profile").exists(), "never created: bash would stop reading ~/.profile");
    fs::write(h.path().join(".bash_profile"), "[ -f ~/.bashrc ] && . ~/.bashrc\n").unwrap();
    let files = install_in(h.path(), "/bin/bash").unwrap();
    assert_eq!(files.len(), 3);
    let p = fs::read_to_string(h.path().join(".bash_profile")).unwrap();
    assert!(p.starts_with(BEGIN) && p.ends_with("[ -f ~/.bashrc ] && . ~/.bashrc\n"), "{p}");
    if have("bash") {
        // A login shell (macOS Terminal) reads the profile, which sources .bashrc: one attach.
        let bin = fake_ptxp(h.path(), 1);
        let home = h.path().to_str().unwrap();
        let path = format!("{}:/usr/bin:/bin", bin.display());
        let out = in_pty(&["bash", "-l", "-i", "-c", "echo still-local"], &shell_env(home, &path));
        assert!(out.contains("still-local"), "{out}");
        assert_eq!(runs(h.path()).len(), 1, "{:?}", runs(h.path()));
    }
    uninstall_in(h.path(), "/bin/bash").unwrap();
    assert_eq!(fs::read_to_string(h.path().join(".bash_profile")).unwrap(), "[ -f ~/.bashrc ] && . ~/.bashrc\n");
}

/// The upgrade path: an old build's block (at the end, no --cwd) needs an
/// update; the current one at the top does not; no block never does.
#[test]
fn an_old_block_needs_an_update_and_the_current_one_does_not() {
    let h = fixture();
    let rc = h.path().join(".zshrc");
    assert!(!needs_update_at(h.path(), "/bin/zsh", None, None), "no block: nothing to update");
    let (_, with_old) = users_rc_with_old_block_at_the_end();
    fs::write(&rc, &with_old).unwrap();
    assert!(needs_update_at(h.path(), "/bin/zsh", None, None));
    install_in(h.path(), "/bin/zsh").unwrap();
    assert!(!needs_update_at(h.path(), "/bin/zsh", None, None));
    // Another ptxp named in it: an update too.
    assert!(needs_update_at(h.path(), "/bin/zsh", Some(Path::new("/opt/ptxp/bin/ptxp")), None));
    // A block left in ~/.zshrc while ZDOTDIR moved zsh's rc: an update.
    let z = h.path().join("zdot");
    fs::create_dir_all(&z).unwrap();
    assert!(needs_update_at(h.path(), "/bin/zsh", None, Some(&z)));
}

/// The block names ~/.local/bin/ptxp when one is installed there (by that
/// path, never canonicalized into a build folder).
#[test]
fn the_hook_names_the_installed_ptxp() {
    let h = fixture();
    let bin = h.path().join(".local/bin");
    fs::create_dir_all(&bin).unwrap();
    let target = h.path().join("target-release-ptxp");
    fs::write(&target, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
    std::os::unix::fs::symlink(&target, bin.join("ptxp")).unwrap();
    assert_eq!(hook_exe(h.path()), Some(bin.join("ptxp")));
    fs::remove_file(bin.join("ptxp")).unwrap();
    assert_ne!(hook_exe(h.path()), Some(bin.join("ptxp")));
}
