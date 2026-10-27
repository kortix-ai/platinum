//! The holder for real, in its own process (it forks: no other test's
//! threads or fds around).

use ptxp_term::hold::*;
use std::io::Read;
use std::time::Duration;

/// A real session in a fixture dir: every byte of a burst, in order; a
/// reconnect from an offset gets exactly the rest; the end is announced.
#[test]
fn a_session_keeps_every_byte_and_resumes_from_an_offset() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-t".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    let mut hello = vec![0, 80, 0, 24, 0];
    frame(&mut c, HELLO, &hello).unwrap();
    frame(&mut c, DATA, b"stty -echo; i=0; while [ $i -lt 3000 ]; do i=$((i+1)); echo L$i; done; echo EN$((1+1))D\n").unwrap();
    let mut got = Vec::new();
    let mut inbuf = Vec::new();
    let mut start = None;
    let mut buf = vec![0u8; 65536];
    c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    while !String::from_utf8_lossy(&got).contains("EN2D\r\n") {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0, "{:?}", String::from_utf8_lossy(&got));
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            match kind {
                START => start = Some(u64::from_be_bytes(p[..8].try_into().unwrap())),
                DATA => got.extend_from_slice(&p),
                _ => {}
            }
        }
    }
    assert_eq!(start, Some(0));
    let text = String::from_utf8_lossy(&got);
    // The shell's prompt ("$ ", or "# " as root) can land in front of the
    // first line: it prints after the typed command's echo, not before it.
    let lines: Vec<&str> = text.split("\r\n").map(|l| l.trim_start_matches(['$', '#', ' '])).filter(|l| l.starts_with('L')).collect();
    assert_eq!(lines.len(), 3000, "every line, none dropped");
    assert!(lines.iter().enumerate().all(|(i, l)| *l == format!("L{}", i + 1)));
    drop(c);
    // Back from the middle: exactly what follows.
    let cut = got.len() as u64 / 2;
    let mut c = connect(d.path(), "tab-t").expect("the session outlived its client");
    hello = vec![0, 80, 0, 24, 1];
    hello.extend_from_slice(&cut.to_be_bytes());
    frame(&mut c, HELLO, &hello).unwrap();
    frame(&mut c, DATA, b"exit 3\n").unwrap();
    c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let (mut again, mut exit) = (Vec::new(), None);
    while exit.is_none() {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0, "the server ended without an exit frame");
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            match kind {
                START => assert_eq!(u64::from_be_bytes(p[..8].try_into().unwrap()), cut),
                DATA => again.extend_from_slice(&p),
                EXIT => exit = Some(i32::from_be_bytes(p[..4].try_into().unwrap())),
                _ => {}
            }
        }
    }
    assert!(again.starts_with(&got[cut as usize..]), "resumes at the byte");
    assert_eq!(exit, Some(3));
    std::thread::sleep(Duration::from_millis(200));
    assert!(connect(d.path(), "tab-t").is_none(), "the server ends with its shell");
}

/// `ptxp hold --resize` sizes the session's PTY from another connection: the
/// shell sees it at once.
#[test]
fn a_resize_from_another_connection_sizes_the_pty() {
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let o = HoldOpts { session: "tab-r".into(), cols: 80, rows: 24, dir: Some("/".into()), from: None };
    std::env::set_var("SHELL", "/bin/sh");
    let mut c = ensure(d.path(), &o).unwrap();
    frame(&mut c, HELLO, &[0, 80, 0, 24, 0]).unwrap();
    let mut r = connect(d.path(), "tab-r").unwrap();
    frame(&mut r, RESIZE, &[0, 120, 0, 33]).unwrap();
    drop(r);
    std::thread::sleep(Duration::from_millis(200));
    frame(&mut c, DATA, b"stty size; echo S$((1+1))Z\n").unwrap();
    c.set_read_timeout(Some(Duration::from_secs(20))).unwrap();
    let (mut got, mut inbuf, mut buf) = (Vec::new(), Vec::new(), vec![0u8; 65536]);
    while !String::from_utf8_lossy(&got).contains("S2Z") {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0);
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            if kind == DATA {
                got.extend_from_slice(&p);
            }
        }
    }
    assert!(String::from_utf8_lossy(&got).contains("33 120"), "{}", String::from_utf8_lossy(&got));
    frame(&mut c, KILL, &[]).unwrap();
}
