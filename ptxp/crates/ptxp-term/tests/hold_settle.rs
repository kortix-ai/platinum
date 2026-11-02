//! A machine that just started may receive its home volume's last writes
//! from before the restart a few seconds late: a window coming back to its
//! session waits for the session's record rather than starting over (its
//! own process: the settling switch is an environment variable).

use ptxp_term::hold::record::{self, Record};
use ptxp_term::hold::*;
use std::io::Read;
use std::time::Duration;

#[test]
fn a_window_coming_back_waits_for_its_record_to_arrive() {
    std::env::set_var("SHELL", "/bin/sh");
    std::env::set_var("PTXP_HOLD_SETTLING", "1");
    std::env::set_var("PTXP_HOLD_RECORD_WAIT_MS", "10000");
    let d = tempfile::Builder::new().prefix("ptxp-hold-").tempdir_in("/tmp").unwrap();
    let recs = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    let cwd = std::fs::canonicalize(work.path()).unwrap().to_string_lossy().into_owned();
    let r = Record { v: 1, session: "tab-late".into(), boot: "old".into(), cwd: cwd.clone(), total: 777, cols: 120, rows: 30, at: 1, ..Record::default() };
    let rp = recs.path().to_path_buf();
    // The record lands 800 ms after the window asked.
    let late = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(800));
        record::save(&rp, &r, b"before the restart\r\n").unwrap();
    });
    let o = HoldOpts { session: "tab-late".into(), cols: 120, rows: 30, dir: Some("/".into()), from: Some(777), records: Some(recs.path().to_path_buf()) };
    let t0 = std::time::Instant::now();
    let mut c = ensure(d.path(), &o).unwrap();
    late.join().unwrap();
    assert!(t0.elapsed() >= Duration::from_millis(700), "it waited: {:?}", t0.elapsed());
    let mut h = vec![0, 120, 0, 30, 1];
    h.extend_from_slice(&777u64.to_be_bytes());
    frame(&mut c, HELLO, &h).unwrap();
    c.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let (mut inbuf, mut buf, mut start) = (Vec::new(), vec![0u8; 65536], None);
    while start.is_none() {
        let k = c.read(&mut buf).unwrap();
        assert!(k > 0);
        inbuf.extend_from_slice(&buf[..k]);
        for (kind, p) in frames(&mut inbuf) {
            if kind == START {
                start = Some(u64::from_be_bytes(p[..8].try_into().unwrap()));
            }
        }
    }
    assert!(start.unwrap() >= 1 << 40, "restored from the record that arrived, not started over");
    frame(&mut c, KILL, &[]).unwrap();
}
