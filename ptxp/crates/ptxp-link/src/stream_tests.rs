//! `ptxp local exec` and `ptxp local port` end to end over a real agent and
//! a daemon session on this machine (the box's socket in a temp dir, the
//! "computer" is this test process): stdin, live output, signals, a
//! terminal, a link that drops and comes back, one that never does, big
//! and binary output, many at once, and this computer's localhost on the box.
use super::*;
use crate::local::{exec_stream_at, ExecIo, ExecOpts, Sig};
use std::time::Instant;

/// One grace = 3 s here (the box's wait for a dropped link; the computer's
/// limits scale with it): set before anything reads it.
fn fast_grace() {
    static ONCE: OnceLock<()> = OnceLock::new();
    ONCE.get_or_init(|| std::env::set_var("PT_LINK_STREAM_GRACE_MS", "3000"));
}

#[derive(Clone, Default)]
struct Sink(Arc<Mutex<Vec<u8>>>, Arc<Mutex<Vec<(Instant, usize)>>>);

impl std::io::Write for Sink {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        self.1.lock().unwrap().push((Instant::now(), b.len()));
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Sink {
    fn text(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

struct Io {
    out: Sink,
    err: Sink,
    sig: tokio::sync::mpsc::UnboundedSender<Sig>,
}

fn io_with(stdin: Option<Box<dyn std::io::Read + Send>>) -> (ExecIo, Io) {
    let (out, err) = (Sink::default(), Sink::default());
    let (sig, rx) = tokio::sync::mpsc::unbounded_channel();
    (ExecIo { stdin, stdout: Box::new(out.clone()), stderr: Box::new(err.clone()), signals: rx, tty_fd: None }, Io { out, err, sig })
}

fn io(stdin: &[u8]) -> (ExecIo, Io) {
    io_with(Some(Box::new(std::io::Cursor::new(stdin.to_vec()))))
}

fn opts(cmd: &str) -> ExecOpts {
    ExecOpts { cmd: cmd.into(), ..ExecOpts::default() }
}

struct Linked {
    h: Home,
    rig: Rig,
    s: Arc<Session>,
    channels: Vec<tokio::task::JoinHandle<()>>,
}

async fn connected(socket: &Path) {
    for _ in 0..500 {
        if local::call_at(socket, Op::Status, Value::Null).await.unwrap()["connected"] == json!(true) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("the link never came up");
}

async fn linked(p: LinkPolicy) -> Linked {
    fast_grace();
    let h = home();
    let rig = agent_rig().await;
    let s = session(&h.path, p);
    s.set_transport(Some(transport(rig.addr, SECRET)));
    let channels = s.spawn_channels();
    connected(&rig.socket).await;
    Linked { h, rig, s, channels }
}

fn all() -> LinkPolicy {
    LinkPolicy { localhost: true, ..policy(&["~"], true, true) }
}

#[tokio::test]
async fn piped_stdin_reaches_the_command_and_its_eof_ends_it() {
    let l = linked(all()).await;
    let (x, o) = io(b"x\nsecond line\n");
    let code = exec_stream_at(&l.rig.socket, &opts("cat"), x).await.unwrap();
    assert_eq!(code, Some(0));
    assert_eq!(o.out.text(), "x\nsecond line\n");
    // No stdin at all: EOF at once, a reader of it ends.
    let (x, o) = io_with(None);
    assert_eq!(exec_stream_at(&l.rig.socket, &opts("wc -c"), x).await.unwrap(), Some(0));
    assert_eq!(o.out.text().trim(), "0");
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn output_streams_live_stdout_and_stderr_apart_and_the_code_kept() {
    let l = linked(all()).await;
    let (x, o) = io(b"");
    let t0 = Instant::now();
    let code = exec_stream_at(&l.rig.socket, &opts("printf first; sleep 1.5; printf oops >&2; printf second; exit 7"), x).await.unwrap();
    assert_eq!(code, Some(7));
    assert_eq!(o.out.text(), "firstsecond");
    assert_eq!(o.err.text(), "oops");
    // "first" arrived well before the command ended.
    let first = o.out.1.lock().unwrap()[0].0;
    assert!(first.duration_since(t0) < Duration::from_millis(1200), "first output after {:?}", first.duration_since(t0));
    assert!(t0.elapsed() >= Duration::from_millis(1500));
    // An exit by signal is 128 + n, as a shell reports it.
    let (x, _) = io(b"");
    assert_eq!(exec_stream_at(&l.rig.socket, &opts("kill -KILL $$"), x).await.unwrap(), Some(128 + libc::SIGKILL));
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn binary_and_big_output_arrive_byte_exact_through_a_slow_reader() {
    let l = linked(all()).await;
    // 6 MB of every byte value through cat (stdin and stdout, both windows several times over).
    let data: Vec<u8> = (0..6_000_000u32).map(|i| (i.wrapping_mul(2654435761) >> 13) as u8).collect();
    let (x, o) = io(&data);
    assert_eq!(exec_stream_at(&l.rig.socket, &opts("cat"), x).await.unwrap(), Some(0));
    assert!(*o.out.0.lock().unwrap() == data, "cat returned {} bytes", o.out.0.lock().unwrap().len());

    // A reader that stalls: the command waits on its pipe, nothing piles up here.
    struct Slow(Sink);
    impl std::io::Write for Slow {
        fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
            std::thread::sleep(Duration::from_millis(2));
            self.0.write(b)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let (mut x, _) = io(b"");
    let sink = Sink::default();
    x.stdout = Box::new(Slow(sink.clone()));
    let s = l.s.clone();
    let peak = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let p2 = peak.clone();
    let watch = tokio::spawn(async move {
        loop {
            p2.fetch_max(s.procs.unacked_max(), std::sync::atomic::Ordering::Relaxed);
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    });
    assert_eq!(exec_stream_at(&l.rig.socket, &opts("head -c 8000000 /dev/zero"), x).await.unwrap(), Some(0));
    watch.abort();
    assert_eq!(sink.0.lock().unwrap().len(), 8_000_000);
    assert!(peak.load(std::sync::atomic::Ordering::Relaxed) as u64 <= crate::stream::WINDOW, "unacknowledged peaked at {}", peak.load(std::sync::atomic::Ordering::Relaxed));
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn ctrl_c_and_sigterm_reach_the_command() {
    let l = linked(all()).await;
    let (x, o) = io_with(None);
    let sock = l.rig.socket.clone();
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts("trap 'echo got-int; exit 3' INT; echo ready; while :; do sleep 0.05; done"), x).await });
    for _ in 0..200 {
        if o.out.text().contains("ready") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    o.sig.send(Sig::Int).unwrap();
    assert_eq!(run.await.unwrap().unwrap(), Some(3));
    assert!(o.out.text().contains("got-int"));

    let (x, o) = io_with(None);
    let sock = l.rig.socket.clone();
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts("trap 'echo got-term; exit 5' TERM; echo ready; while :; do sleep 0.05; done"), x).await });
    for _ in 0..200 {
        if o.out.text().contains("ready") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    o.sig.send(Sig::Term).unwrap();
    assert_eq!(run.await.unwrap().unwrap(), Some(5));
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn three_ctrl_c_never_trap_the_caller_and_a_killed_caller_kills_the_command() {
    let l = linked(all()).await;
    let pidf = l.h.path.join("pid");
    let (x, o) = io_with(None);
    let sock = l.rig.socket.clone();
    let cmd = format!("trap '' INT; echo $$ > '{}'; echo ready; while :; do sleep 0.05; done", pidf.display());
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts(&cmd), x).await });
    for _ in 0..200 {
        if o.out.text().contains("ready") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    for _ in 0..3 {
        o.sig.send(Sig::Int).unwrap();
    }
    let t0 = Instant::now();
    let e = run.await.unwrap().unwrap_err().to_string();
    assert!(e.contains("stopped waiting"), "{e}");
    assert!(t0.elapsed() < Duration::from_secs(2));
    let pid: i32 = std::fs::read_to_string(&pidf).unwrap().trim().parse().unwrap();
    assert!(gone(pid).await, "the command outlived its caller");

    // The caller killed outright (its socket closes): the command is hung up.
    let (x, o) = io_with(None);
    let sock = l.rig.socket.clone();
    let cmd = format!("echo $$ > '{}'; echo ready; exec sleep 60", pidf.display());
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts(&cmd), x).await });
    for _ in 0..200 {
        if o.out.text().contains("ready") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let pid: i32 = std::fs::read_to_string(&pidf).unwrap().trim().parse().unwrap();
    run.abort();
    assert!(gone(pid).await, "a killed caller left its command running");
    l.channels.iter().for_each(|c| c.abort());
}

/// `pid` exits within 6 s.
async fn gone(pid: i32) -> bool {
    for _ in 0..600 {
        // SAFETY: signal 0 only checks the pid exists.
        if unsafe { libc::kill(pid, 0) } != 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

#[tokio::test]
async fn a_long_command_has_no_cap_and_survives_the_link_dropping_and_coming_back() {
    let l = linked(all()).await;
    let (x, o) = io(b"input after the drop\n");
    let sock = l.rig.socket.clone();
    // Reads its stdin only after the drop: what the box sent is resent, once.
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts("for i in 1 2 3 4 5 6; do echo tick $i; sleep 0.3; done; cat; echo done"), x).await });
    for _ in 0..300 {
        if o.out.text().contains("tick 2") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // The link drops (the daemon's connections end) and a new one comes up from the same computer.
    l.channels.iter().for_each(|c| c.abort());
    tokio::time::sleep(Duration::from_millis(400)).await;
    let ch2 = l.s.spawn_channels();
    let code = tokio::time::timeout(Duration::from_secs(20), run).await.expect("resumed").unwrap().unwrap();
    assert_eq!(code, Some(0), "stderr: {}", o.err.text());
    let out = o.out.text();
    let want: String = (1..=6).map(|i| format!("tick {i}\n")).collect::<String>() + "input after the drop\ndone\n";
    assert_eq!(out, want, "every line once, in order");
    ch2.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn a_link_that_never_comes_back_fails_the_caller_in_one_line_and_the_command_stops() {
    let l = linked(all()).await;
    let pidf = l.h.path.join("pid");
    let (x, o) = io_with(None);
    let sock = l.rig.socket.clone();
    let cmd = format!("echo $$ > '{}'; echo ready; exec sleep 60", pidf.display());
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts(&cmd), x).await });
    for _ in 0..200 {
        if o.out.text().contains("ready") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let pid: i32 = std::fs::read_to_string(&pidf).unwrap().trim().parse().unwrap();
    let t0 = Instant::now();
    l.channels.iter().for_each(|c| c.abort());
    let e = tokio::time::timeout(Duration::from_secs(10), run).await.expect("never hangs").unwrap().unwrap_err().to_string();
    assert!(e.contains("stopped answering") && e.contains("ptxp local status"), "{e}");
    assert!(t0.elapsed() < Duration::from_secs(6));
    assert!(o.err.text().contains("link to your computer dropped"), "the wait was said: {}", o.err.text());
    // The computer stops a command no box came back for (ORPHAN_MAX, scaled: 6 s here).
    let mut stopped = false;
    for _ in 0..1000 {
        // SAFETY: signal 0 only checks the pid exists.
        if unsafe { libc::kill(pid, 0) } != 0 {
            stopped = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(stopped && l.s.procs.is_empty());
}

#[tokio::test]
async fn not_connected_and_not_allowed_fail_fast_with_the_fix() {
    fast_grace();
    let rig = agent_rig().await;
    let (x, _) = io(b"");
    let t0 = Instant::now();
    let e = exec_stream_at(&rig.socket, &opts("true"), x).await.unwrap_err().to_string();
    assert!(e.contains("not connected") && e.contains("ptxp attach"), "{e}");
    assert!(t0.elapsed() < Duration::from_secs(1));
    let l = linked(policy(&["~"], true, false)).await;
    let (x, _) = io(b"");
    let e = exec_stream_at(&l.rig.socket, &opts("true"), x).await.unwrap_err().to_string();
    assert!(e.contains("not allowed") && e.contains("--allow-exec"), "{e}");
    let missing = rig.socket.with_file_name("none.sock");
    let (x, _) = io(b"");
    assert!(exec_stream_at(&missing, &opts("true"), x).await.unwrap_err().to_string().contains("no link agent"));
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn many_commands_at_once_keep_their_own_streams() {
    let l = linked(all()).await;
    let mut runs = Vec::new();
    for i in 0..12 {
        let (x, o) = io(format!("in-{i}\n").as_bytes());
        let sock = l.rig.socket.clone();
        runs.push((i, o, tokio::spawn(async move { exec_stream_at(&sock, &opts(&format!("sleep 0.$((RANDOM % 5)); cat; echo out-{i} >&2; exit {i}")), x).await })));
    }
    for (i, o, r) in runs {
        assert_eq!(r.await.unwrap().unwrap(), Some(i));
        assert_eq!(o.out.text(), format!("in-{i}\n"));
        assert_eq!(o.err.text(), format!("out-{i}\n"));
    }
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn a_terminal_on_the_computer_with_t() {
    let l = linked(all()).await;
    let (x, o) = io(b"");
    let o2 = ExecOpts { tty: true, ..opts("test -t 0 && test -t 1 && echo tty; stty size") };
    assert_eq!(exec_stream_at(&l.rig.socket, &o2, x).await.unwrap(), Some(0));
    let t = o.out.text();
    assert!(t.contains("tty\r\n") && t.contains("24 80"), "{t:?}");
    // Keys typed into it reach the program (the PTY echoes them too).
    let (x, o) = io(b"hello\n");
    let o2 = ExecOpts { tty: true, ..opts("read l; echo got:$l") };
    assert_eq!(exec_stream_at(&l.rig.socket, &o2, x).await.unwrap(), Some(0));
    assert!(o.out.text().contains("got:hello"), "{:?}", o.out.text());
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn timeout_stops_the_command_with_124() {
    let l = linked(all()).await;
    let (x, o) = io_with(None);
    let o2 = ExecOpts { timeout: Some(Duration::from_millis(500)), ..opts("sleep 30") };
    let t0 = Instant::now();
    assert_eq!(exec_stream_at(&l.rig.socket, &o2, x).await.unwrap(), Some(124));
    assert!(t0.elapsed() < Duration::from_secs(4));
    assert!(o.err.text().contains("--timeout"));
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn the_computers_localhost_port_on_the_box() {
    let l = linked(all()).await;
    let port = echo_server().await;
    // The box side is this same machine: the same number is taken, so it lands elsewhere.
    let v = local::call_at(&l.rig.socket, Op::LocalPort, json!({ "port": port })).await.unwrap();
    let bp = v["forward"]["box_port"].as_u64().unwrap() as u16;
    assert_ne!(bp, port);
    let mut c = TcpStream::connect(("127.0.0.1", bp)).await.unwrap();
    let data: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
    c.write_all(&data).await.unwrap();
    c.shutdown().await.unwrap();
    let mut back = Vec::new();
    tokio::time::timeout(Duration::from_secs(10), c.read_to_end(&mut back)).await.unwrap().unwrap();
    let mut want = data.clone();
    want.extend_from_slice(b"#300000");
    assert!(back == want, "echo returned {} bytes", back.len());
    // Listed, and in status.
    let v = local::call_at(&l.rig.socket, Op::LocalPort, json!({})).await.unwrap();
    assert_eq!(v["ports"][0]["port"], json!(port));
    let st = local::call_at(&l.rig.socket, Op::Status, Value::Null).await.unwrap();
    assert_eq!(st["local_ports"][0]["box_port"], json!(bp));
    // A port with nothing behind it on the computer: the box's client is refused, nothing hangs.
    let dead = {
        let t = TcpListener::bind("127.0.0.1:0").await.unwrap();
        t.local_addr().unwrap().port()
    };
    // (Its box port picked apart from it: here the box and the computer are one machine.)
    let free = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
    let v = local::call_at(&l.rig.socket, Op::LocalPort, json!({ "port": dead, "box_port": free })).await.unwrap();
    let dbp = v["forward"]["box_port"].as_u64().unwrap() as u16;
    let mut c = TcpStream::connect(("127.0.0.1", dbp)).await.unwrap();
    let mut b = Vec::new();
    let n = tokio::time::timeout(Duration::from_secs(10), c.read_to_end(&mut b)).await.unwrap().unwrap_or(0);
    assert_eq!(n, 0);
    // Stopped: its port closes.
    local::call_at(&l.rig.socket, Op::LocalPort, json!({ "port": port, "stop": true })).await.unwrap();
    let mut closed = false;
    for _ in 0..100 {
        if TcpStream::connect(("127.0.0.1", bp)).await.is_err() {
            closed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(closed);
    l.channels.iter().for_each(|c| c.abort());
}

#[tokio::test]
async fn the_computers_localhost_can_be_turned_off() {
    let l = linked(LinkPolicy { localhost: false, ..all() }).await;
    let port = echo_server().await;
    let v = local::call_at(&l.rig.socket, Op::LocalPort, json!({ "port": port })).await.unwrap();
    let bp = v["forward"]["box_port"].as_u64().unwrap() as u16;
    let mut c = TcpStream::connect(("127.0.0.1", bp)).await.unwrap();
    c.write_all(b"x").await.unwrap();
    let mut b = Vec::new();
    let n = tokio::time::timeout(Duration::from_secs(10), c.read_to_end(&mut b)).await.unwrap().unwrap_or(0);
    assert_eq!(n, 0, "refused while --deny-localhost");
    l.channels.iter().for_each(|c| c.abort());
}

#[test]
fn the_interactive_path_is_read_between_markers() {
    assert_eq!(crate::shell::parse_marked("noise\n\x1b]0;title\x07__PTXP_PATH_BEGIN__/a:/b__PTXP_PATH_END__\nmore"), Some("/a:/b".into()));
    assert_eq!(crate::shell::parse_marked("nothing"), None);
}

#[tokio::test]
async fn the_rc_files_path_is_captured_and_the_command_gets_it_after_the_profile() {
    let Some(bash) = ["/bin/bash", "/usr/bin/bash"].into_iter().map(PathBuf::from).find(|p| p.exists()) else { return };
    let h = home();
    // Noise and a tool dir added only for interactive shells, as a .zshrc does it.
    std::fs::write(h.path.join(".bash_profile"), "echo 'welcome!'\n[ -n \"$PS1\" ] && export PATH=\"$HOME/.bun/bin:$PATH\"\nprintf '\\033]0;title\\007\\n'\n").unwrap();
    let p = crate::shell::capture(&bash, &h.path).await.expect("captured");
    assert!(p.starts_with(&format!("{}/.bun/bin:", h.path.display())), "{p}");
    // The command sees that PATH, its own $1 and no variable of ours.
    let mut c = crate::shell::command(&bash, "echo \"$PATH|$1|${__ptxp_c-unset}|${__PTXP_PATH-unset}\"", Some("/x/bin:/usr/bin:/bin"));
    c.env("HOME", &h.path);
    let out = c.output().unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout).lines().last().unwrap(), "/x/bin:/usr/bin:/bin||unset|unset");
    // Its exit code passes through.
    let mut c = crate::shell::command(&bash, "exit 9", Some("/usr/bin:/bin"));
    c.env("HOME", &h.path);
    assert_eq!(c.status().unwrap().code(), Some(9));
}

#[tokio::test]
async fn a_link_that_stops_here_tells_the_caller_at_once() {
    let l = linked(all()).await;
    let (x, o) = io_with(None);
    let sock = l.rig.socket.clone();
    let run = tokio::spawn(async move { exec_stream_at(&sock, &opts("echo ready; exec sleep 60"), x).await });
    for _ in 0..200 {
        if o.out.text().contains("ready") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let t0 = Instant::now();
    l.s.procs.stop_all("the link on your computer stopped");
    let e = run.await.unwrap().unwrap_err().to_string();
    assert!(e.contains("the link on your computer stopped") && e.contains("ptxp local status"), "{e}");
    assert!(t0.elapsed() < Duration::from_secs(2));
    l.channels.iter().for_each(|c| c.abort());
}
