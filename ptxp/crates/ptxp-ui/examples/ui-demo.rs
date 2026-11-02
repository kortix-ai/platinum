//! `cargo run -p ptxp-ui --example ui-demo [-- gallery [width] | frames W F0 F1]`.
fn main() -> std::io::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("gallery") => {
            let w = args.get(1).and_then(|w| w.parse().ok()).unwrap_or(100);
            let plain = args.get(2).is_some_and(|p| p == "plain");
            let caps = if plain { ptxp_ui::Caps::plain().at_width(w) } else { ptxp_ui::Caps::rich(w) };
            eprintln!("{}", ptxp_ui::gallery(&caps));
            Ok(())
        }
        Some("frames") => {
            let w: usize = args.get(1).and_then(|w| w.parse().ok()).unwrap_or(90);
            let a: u32 = args.get(2).and_then(|w| w.parse().ok()).unwrap_or(0);
            let b: u32 = args.get(3).and_then(|w| w.parse().ok()).unwrap_or(12);
            let caps = ptxp_ui::Caps { color: false, ..ptxp_ui::Caps::rich(w as u16) };
            for f in a..=b {
                println!("frame {f}");
                for r in ptxp_ui::brand::rows(f, w, &caps) {
                    println!("|{r}");
                }
            }
            Ok(())
        }
        _ => ptxp_ui::demo(),
    }
}
