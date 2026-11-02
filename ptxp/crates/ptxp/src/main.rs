// ptxp: parse, then run. Commands that need no network run without a tokio
// runtime; the rest get one multi-thread runtime, built after the first
// output is on screen (DESIGN.md "Performance").
fn main() {
    std::process::exit(ptxp::main());
}
