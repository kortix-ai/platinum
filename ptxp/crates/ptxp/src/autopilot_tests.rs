use super::*;

fn load(cpus: u32, load1: f64, cpu_psi: f64, sessions: u32) -> Load {
    Load { cpus, load1, cpu_psi: Some(cpu_psi), mem_psi: Some(0.0), mem_total_kb: 100_000, mem_avail_kb: 80_000, sessions }
}

fn reading(l: Load, agents: &[(&str, u32)], attached: u32) -> Reading {
    Reading { load: l, agents: agents.iter().map(|(k, n)| (k.to_string(), *n)).collect(), attached }
}

fn calm() -> Reading {
    reading(load(4, 0.02, 0.0, 0), &[], 0)
}

fn view(name: &str, running: bool, r: Option<Reading>) -> View {
    View { name: name.into(), id: format!("sbx_{name}"), state: if running { "running".into() } else { "stopped".into() }, running, startable: !running, primary: name == "main", cpu: 4, ram_mb: 8192, reading: r }
}

const MIN: u64 = 60_000;

#[test]
fn the_settings_come_from_ptxp_toml_and_keep_the_rest_of_it() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("platinum/ptxp.toml");
    assert_eq!(read_config_at(&p), Config::default(), "no file: the defaults");
    assert!(!Config::default().enabled, "off until turned on");
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, "new-window = \"ask\"\n[ports]\n5432 = 15432\n").unwrap();
    set_at(&p, &[("enabled".into(), toml::Value::Boolean(true)), check_value("max-boxes", "6").unwrap(), check_value("max-hourly-usd", "$4.5").unwrap()]).unwrap();
    let c = read_config_at(&p);
    assert!(c.enabled);
    assert_eq!((c.max_boxes, c.max_hourly_usd, c.idle_stop_minutes), (6, 4.5, 20));
    let text = std::fs::read_to_string(&p).unwrap();
    assert!(text.contains("new-window") && text.contains("15432"), "the rest is kept: {text}");
    let t: toml::Table = text.parse().unwrap();
    assert_eq!(t["ports"]["5432"].as_integer(), Some(15432));
    assert_eq!(t["new-window"].as_str(), Some("ask"));
    assert!(check_value("max-boxes", "0").is_err() && check_value("max-boxes", "x").is_err());
    assert!(check_value("nope", "1").is_err());
    assert!(check_value("ask-above-usd", "-1").is_err());
    assert_eq!(check_value("idle-stop-minutes", "45").unwrap(), ("idle_stop_minutes".to_string(), toml::Value::Integer(45)));
    // Bad values in the file are the defaults, never a crash.
    assert_eq!(parse_config("[autopilot]\nmax_boxes = \"many\"\nagents_per_box = 0\n").max_boxes, 4);
    assert_eq!(parse_config("[autopilot]\nagents_per_box = 0\n").agents_per_box, 1);
    std::fs::write(&p, "not = [toml").unwrap();
    assert!(set_at(&p, &[("enabled".into(), toml::Value::Boolean(false))]).is_err(), "a file that does not parse is never overwritten");
}

#[test]
fn a_box_reads_its_load_agents_and_attached_terminals() {
    let out = "#cpus\n4\n#loadavg\n0.50 0.4 0.3 1/200 99\n#psi_cpu\nsome avg10=1.00 avg60=0 avg300=0 total=1\n#psi_mem\nsome avg10=0.00 avg60=0 avg300=0 total=0\n#meminfo\nMemTotal: 1000 kB\nMemAvailable: 800 kB\n#tabs\ntab-a\t/work\n#agents\nclaude\nclaude\ncodex\nbash\n#attached\nt\n";
    let r = parse_reading(out).unwrap();
    assert_eq!(r.agents, BTreeMap::from([("claude".to_string(), 2), ("codex".to_string(), 1)]), "only the four agents count");
    assert_eq!((r.attached, r.load.sessions, r.agents_total()), (1, 1, 3));
    assert!(!r.idle());
    assert!(r.full(&Config::default()), "3 agents fill a box by default");
    assert!(parse_reading("#agents\nclaude\n").is_none(), "no load: not read");
    assert!(calm().idle());
    assert!(!reading(load(4, 2.0, 0.0, 0), &[], 0).idle(), "CPU in use");
    assert!(!reading(load(4, 0.0, 0.0, 1), &[], 0).idle(), "a held session");
}

#[test]
fn an_extra_box_idle_for_the_window_is_stopped_main_never() {
    let c = Config { enabled: true, idle_stop_minutes: 20, ..Config::default() };
    let mut mem = Memory::default();
    let vs = vec![view("main", true, Some(calm())), view("main-1", true, Some(calm())), view("main-2", false, None)];
    assert!(tick(&c, &vs, 0, &mut mem).is_empty(), "idle starts now");
    assert!(tick(&c, &vs, 19 * MIN, &mut mem).is_empty());
    let d = tick(&c, &vs, 20 * MIN, &mut mem);
    assert_eq!(d, vec![Decision::Stop { r#box: "main-1".into(), idle_minutes: 20 }], "main, the primary, is never stopped: it stays on until ptxp stop");
    // Work in between restarts the clock.
    let mut mem = Memory::default();
    tick(&c, &vs, 0, &mut mem);
    let busy = vec![view("main-1", true, Some(reading(load(4, 0.0, 0.0, 0), &[("claude", 1)], 0)))];
    tick(&c, &busy, 10 * MIN, &mut mem);
    assert!(tick(&c, &vs, 25 * MIN, &mut mem).is_empty(), "idle again only since minute 25");
    assert_eq!(tick(&c, &vs, 45 * MIN, &mut mem).len(), 1);
}

#[test]
fn a_box_with_a_terminal_attached_or_not_read_is_never_touched() {
    let c = Config { enabled: true, idle_stop_minutes: 1, ..Config::default() };
    let mut mem = Memory::default();
    let attached = reading(load(4, 0.0, 0.0, 1), &[], 1);
    let vs = vec![view("main-1", true, Some(attached)), view("main-2", true, None)];
    for t in [0, 30 * MIN, 600 * MIN] {
        let d = tick(&c, &vs, t, &mut mem);
        assert!(!d.iter().any(|d| matches!(d, Decision::Stop { .. })), "{d:?}");
        assert_eq!(d, vec![Decision::Keep { r#box: "main-1".into(), why: "a terminal is attached".into() }]);
    }
}

#[test]
fn a_box_turning_busy_is_said_once() {
    let c = Config::default();
    let mut mem = Memory::default();
    let hot = vec![view("main", true, Some(reading(load(2, 3.0, 60.0, 2), &[("claude", 1)], 1)))];
    let d = tick(&c, &hot, 0, &mut mem);
    assert!(matches!(&d[..], [Decision::Busy { r#box, reasons, agents: 1 }] if r#box == "main" && reasons.contains(&"cpu".to_string())), "{d:?}");
    assert!(tick(&c, &hot, MIN, &mut mem).is_empty(), "still busy: nothing new");
    tick(&c, &[view("main", true, Some(calm()))], 2 * MIN, &mut mem);
    assert_eq!(tick(&c, &hot, 3 * MIN, &mut mem).len(), 1, "busy again");
    let crowded = vec![view("main", true, Some(reading(load(8, 0.1, 0.0, 0), &[("claude", 2), ("codex", 1)], 0)))];
    let d = tick(&c, &crowded, 0, &mut Memory::default());
    assert!(matches!(&d[..], [Decision::Busy { reasons, agents: 3, .. }] if reasons == &vec!["agents".to_string()]), "{d:?}");
}

fn flat(cpu: u32, ram_mb: u32) -> f64 {
    // $0.10 per 4 cpu · 8 GB box.
    (cpu as f64 / 4.0 + ram_mb as f64 / 8192.0) * 0.05
}

const SIZE: spec::Size = spec::Size { cpu: 4, ram_mb: 8192, disk_gb: 40 };

fn names(n: usize) -> Vec<String> {
    (1..=n).map(|i| format!("main-{}", i + 10)).collect()
}

#[test]
fn agents_get_idle_boxes_first_then_sleeping_ones_then_new_ones() {
    let c = Config { max_boxes: 10, max_hourly_usd: 100.0, ask_above_usd: 0.15, ..Config::default() };
    let vs = vec![
        view("main", true, Some(calm())),
        view("main-1", true, Some(calm())),
        view("main-2", true, Some(reading(load(4, 0.1, 0.0, 0), &[("claude", 1)], 0))),
        view("main-3", false, None),
        view("asker", true, Some(calm())),
    ];
    let p = plan_scale(&c, &vs, 4, "asker", SIZE, &names(4), &flat);
    let got: Vec<(&str, How)> = p.take.iter().map(|t| (t.name.as_str(), t.how)).collect();
    assert_eq!(got, vec![("main-1", How::Idle), ("main-3", How::Started), ("main-11", How::Created), ("main-12", How::Created)], "never main, never the asker, never a box with an agent");
    assert_eq!(p.refused, 0);
    assert!((p.added_usd_per_hour - 0.3).abs() < 1e-9, "{}", p.added_usd_per_hour);
    assert!(p.ask, "$0.30/h added is over the $0.15 threshold");
    let one = plan_scale(&c, &vs, 1, "asker", SIZE, &names(1), &flat);
    assert_eq!((one.take.len(), one.added_usd_per_hour, one.ask), (1, 0.0, false), "an idle box costs nothing more and is not asked about");
}

#[test]
fn the_budget_caps_the_boxes_and_the_run_rate() {
    let vs = vec![view("main", true, Some(calm())), view("main-1", false, None)];
    let c = Config { max_boxes: 2, max_hourly_usd: 100.0, ..Config::default() };
    let p = plan_scale(&c, &vs, 3, "main", SIZE, &names(3), &flat);
    assert_eq!((p.take.len(), p.refused), (1, 2));
    assert!(p.why.as_deref().unwrap().contains("max 2 boxes"), "{:?}", p.why);
    let c = Config { max_boxes: 10, max_hourly_usd: 0.25, ..Config::default() };
    let p = plan_scale(&c, &vs, 3, "main", SIZE, &names(3), &flat);
    assert_eq!((p.take.len(), p.refused), (1, 2), "main 0.10 + one 0.10 fits 0.25; a third box would not");
    assert!(p.why.as_deref().unwrap().contains("$0.25/h"), "{:?}", p.why);
    assert!((p.running_usd_per_hour - 0.1).abs() < 1e-9);
}

#[test]
fn new_names_are_the_next_free_ones() {
    let have = vec!["main".to_string(), "main-1".into(), "main-3".into()];
    assert_eq!(free_names("main", &have, 3), vec!["main-2", "main-4", "main-5"]);
    assert!(free_names("main", &have, 0).is_empty());
}

#[test]
fn the_ask_hook_answers_yes_and_no() {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    // SAFETY: tests in this file do not read this variable elsewhere.
    unsafe { std::env::set_var("PTXP_AUTOPILOT_ASK_CMD", "test \"$2\" = yes #") };
    assert!(rt.block_on(dialog("t".into(), "yes".into())));
    assert!(!rt.block_on(dialog("t".into(), "no".into())));
    unsafe { std::env::remove_var("PTXP_AUTOPILOT_ASK_CMD") };
}

#[test]
fn the_probe_counts_on_this_machine_when_it_has_proc() {
    if !Path::new("/proc/self/stat").exists() {
        return;
    }
    let o = std::process::Command::new("sh").arg("-c").arg(probe_script()).output().unwrap();
    assert!(parse_reading(&String::from_utf8_lossy(&o.stdout)).is_some());
}

#[test]
fn the_granted_text_names_each_box_and_what_was_refused() {
    let v = json!({"boxes":[{"name":"main-1","how":"idle","ok":true,"size":"4 cpu · 8 GB"},{"name":"main-2","how":"created","ok":false,"error":"no saved machine"}],
        "plan":{"refused":1,"why":"max 2 boxes running","added_usd_per_hour":0.42},"declined":false});
    let t = granted_text(&v);
    assert!(t.contains("main-1\tidle\t4 cpu · 8 GB\tptxp attach main-1"), "{t}");
    assert!(t.contains("main-2\tcreated\tfailed: no saved machine"), "{t}");
    assert!(t.contains("1 agent(s) without a box: max 2 boxes running"), "{t}");
    assert!(t.contains("$0.42/h"), "{t}");
    let no = granted_text(&json!({"boxes":[],"plan":{"refused":2},"declined":true}));
    assert!(no.contains("said no"), "{no}");
}
