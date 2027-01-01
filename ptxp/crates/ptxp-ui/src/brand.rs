//! The PTXP mark and its procedural field.
//!
//! A cloud of silver particles drifts on the right of the band; for the
//! first [`CONDENSE`] frames particles leave it and condense into the mark,
//! cell by cell, over a faint ghost of the letters. Then the field is calm:
//! the cloud breathes, a few motes drift toward the mark, a pulse runs along
//! the horizon and a glint sweeps the metal now and then. The spirit is
//! prime-agent's banner (`install-rust.sh` `field()`); the motion is ours,
//! after the platinum.dev landing cloud.
//!
//! A frame is a pure function of `(frame, width)`: integer hashes and fixed
//! float formulas, no clock and no RNG, so tests pin it and a screenshot is
//! reproducible.

use super::Caps;
use std::io;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// The mark, half-block pixel art: P T X P, 36 columns by 4 rows.
pub const MARK: [&str; 4] = [
    "██▀▀▀▀▄  ▀▀▀██▀▀▀  ▀█▄  ▄█▀  ██▀▀▀▀▄",
    "██▄▄▄▄▀     ██       ▀██▀    ██▄▄▄▄▀",
    "██          ██       ▄██▄    ██     ",
    "██          ██     ▄█▀  ▀█▄  ██     ",
];
pub const MARK_W: usize = 36;
/// The field band: one row of air above and below the mark.
pub const BAND_H: usize = MARK.len() + 2;
/// Columns left of the mark.
pub const INDENT: usize = 3;
/// Below this width the band is skipped and only the wordmark line shows.
pub const MIN_WIDTH: usize = 48;
/// One tick of the field.
pub const TICK: Duration = Duration::from_millis(120);
/// Frames until every particle has landed (~1.1 s): the splash's length.
pub const CONDENSE: u32 = 9;
/// The band never grows past this many columns: a calm strip, not a wall.
pub const MAX_W: usize = 96;
/// The tagline under the band.
pub const TAGLINE: &str = "the Platinum Experience";
pub const TAGLINE_2: &str = "cloud-first development";

const H: usize = BAND_H;
/// The mark's top row inside the band.
const MARK_Y: usize = 1;

/// What a cell of the field is, which picks its tone.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layer {
    Empty,
    /// Ambient haze, twinkling (Faint).
    Dust,
    /// The cloud's body: `·` thin, `•` dense (Dim to silver).
    Cloud,
    /// A letter cell no particle has reached yet (Faint `·`).
    Ghost,
    /// The ground line under the mark (Faint; `━` is its Accent pulse).
    Horizon,
    /// A particle in flight: `•` head (Accent), `·` tail (deep accent).
    Trace,
    /// A letter cell in the frame its particle lands (bright accent).
    Spark,
    /// The mark itself (silver, top row brightest).
    Mark,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Cell {
    pub ch: char,
    pub layer: Layer,
    /// Higher wins when two layers land on one cell.
    pub pri: u8,
}

const EMPTY: Cell = Cell { ch: ' ', layer: Layer::Empty, pri: 0 };

/// The band's width on a terminal of `cols` columns (one column spare so
/// the last cell never triggers a wrap).
pub fn band_width(cols: usize) -> usize {
    cols.saturating_sub(1).min(MAX_W)
}

// ── deterministic noise ──────────────────────────────────────────────────────

/// lowbias32: a full-avalanche integer hash.
fn hash(mut x: u32) -> u32 {
    x ^= x >> 16;
    x = x.wrapping_mul(0x7feb_352d);
    x ^= x >> 15;
    x = x.wrapping_mul(0x846c_a68b);
    x ^ (x >> 16)
}

fn h3(a: u32, b: u32, c: u32) -> u32 {
    hash(a.wrapping_mul(0x9e37_79b1) ^ hash(b.wrapping_mul(0x85eb_ca77) ^ hash(c.wrapping_add(0xc2b2_ae3d))))
}

fn unit(h: u32) -> f32 {
    h as f32 / 4_294_967_296.0
}

fn smooth(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

// ── the cloud ────────────────────────────────────────────────────────────────

/// Where the cloud begins: right of the mark, at half the band at least.
fn cloud_x0(w: usize) -> usize {
    (INDENT + MARK_W + 4).max(w * 50 / 100)
}

struct Puff {
    cx: f32,
    cy: f32,
    rx: f32,
    ry: f32,
}

/// Five puffs that breathe and sway in place (no translation, so nothing
/// ever pops in at an edge).
fn puffs(frame: u32, w: usize) -> Vec<Puff> {
    let x0 = cloud_x0(w) as f32;
    let span = (w as f32 - x0).max(0.0);
    // (x along the cloud, row of the centre, radius as a share of the span):
    // a bank that rises from the lower right toward the mark.
    const AT: [(f32, f32, f32); 5] = [(0.10, 4.6, 0.12), (0.30, 3.6, 0.17), (0.52, 2.9, 0.19), (0.74, 3.4, 0.17), (0.93, 2.2, 0.13)];
    let f = frame as f32;
    AT.iter()
        .enumerate()
        .map(|(k, &(px, py, pr))| {
            let k = k as f32;
            let breathe = 1.0 + 0.09 * (f * 0.11 + k * 1.7).sin();
            let rx = (span * pr * breathe).max(2.5);
            Puff {
                cx: x0 + span * px + 2.2 * (f * 0.08 + k * 1.3).sin(),
                cy: py + 0.45 * (f * 0.065 + k * 2.1).sin(),
                rx,
                // Cells are about twice as tall as wide.
                ry: (rx / 2.3).max(1.3),
            }
        })
        .collect()
}

fn density(puffs: &[Puff], x: f32, y: f32) -> f32 {
    puffs
        .iter()
        .map(|p| {
            let dx = (x - p.cx) / p.rx;
            let dy = (y - p.cy) / p.ry;
            1.0 - (dx * dx + dy * dy).sqrt()
        })
        .fold(0.0, f32::max)
}

// ── the particles ────────────────────────────────────────────────────────────

struct Particle {
    dst: (usize, usize),
    src: (f32, f32),
    start: u32,
    arrive: u32,
    ch: char,
}

/// One particle per letter cell. The right-hand letters are nearest the
/// cloud and land first, so the mark fills in toward the reader.
fn particles(w: usize) -> Vec<Particle> {
    let cloud = puffs(0, w);
    let has_cloud = w > cloud_x0(w) + 3;
    let mut out = Vec::with_capacity(96);
    let mut i = 0u32;
    for (y, row) in MARK.iter().enumerate() {
        for (x, ch) in row.chars().enumerate() {
            if ch == ' ' {
                continue;
            }
            let h = hash(i.wrapping_mul(0x2545_f491) ^ 0x51);
            i += 1;
            let lane = ((MARK_W - 1 - x) * 4 / MARK_W) as u32;
            let arrive = (2 + lane + h % 3).min(CONDENSE - 1);
            let travel = 2 + (h >> 8) % 3;
            let src = if has_cloud {
                let p = &cloud[(h >> 4) as usize % cloud.len()];
                let sx = p.cx + (unit(hash(h ^ 0xa1)) - 0.5) * p.rx * 1.2;
                let sy = p.cy + (unit(hash(h ^ 0xb2)) - 0.5) * p.ry * 1.6;
                (sx.min(w as f32 - 1.0), sy.clamp(0.0, (H - 1) as f32))
            } else {
                ((w.saturating_sub(1 + (h >> 12) as usize % 5)) as f32, ((h >> 20) as usize % H) as f32)
            };
            out.push(Particle { dst: (INDENT + x, MARK_Y + y), src, start: arrive.saturating_sub(travel), arrive, ch });
        }
    }
    out
}

fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

// ── the canvas ───────────────────────────────────────────────────────────────

fn in_mark_box(x: usize, y: usize) -> bool {
    (INDENT..INDENT + MARK_W).contains(&x) && (MARK_Y..MARK_Y + MARK.len()).contains(&y)
}

fn put(c: &mut [Vec<Cell>], x: i64, y: i64, ch: char, layer: Layer, pri: u8) {
    if x < 0 || y < 0 || y as usize >= c.len() || x as usize >= c[0].len() {
        return;
    }
    let cell = &mut c[y as usize][x as usize];
    if cell.pri <= pri {
        *cell = Cell { ch, layer, pri };
    }
}

/// Frame `frame` of the field, `width` × [`BAND_H`] cells. Deterministic in
/// (frame, width): the same frame at the same width is the same canvas.
pub fn field(frame: u32, width: usize) -> Vec<Vec<Cell>> {
    canvas(frame, width, false)
}

/// The frozen field: the cloud as at `frame`, the mark whole, nothing in
/// motion (no particles, motes or pulse). What stays on screen.
pub fn still(frame: u32, width: usize) -> Vec<Vec<Cell>> {
    canvas(frame, width, true)
}

fn canvas(frame: u32, w: usize, still: bool) -> Vec<Vec<Cell>> {
    let mut c = vec![vec![EMPTY; w]; H];
    if w == 0 {
        return c;
    }
    let f = frame;
    let settled = still || f >= CONDENSE;

    // Haze: sparse twinkling dots everywhere but the letters.
    for y in 0..H {
        for x in 0..w {
            if !in_mark_box(x, y) && h3(x as u32, y as u32, f / 4) % 109 < 2 {
                put(&mut c, x as i64, y as i64, '·', Layer::Dust, 1);
            }
        }
    }

    // The cloud: give up a fifth of its matter while the mark condenses.
    let x0 = cloud_x0(w);
    if w > x0 + 3 {
        let ps = puffs(f, w);
        let matter = if settled { 0.8 } else { 1.0 - 0.2 * f as f32 / CONDENSE as f32 };
        for y in 0..H {
            for x in x0.saturating_sub(3)..w {
                let taper = ((x as f32 - x0 as f32 + 3.0) / 7.0).clamp(0.0, 1.0);
                let n = unit(h3(x as u32, y as u32, f / 3 + 7));
                let v = density(&ps, x as f32, y as f32) * matter * taper + (n - 0.5) * 0.32;
                if v > 0.66 {
                    put(&mut c, x as i64, y as i64, '•', Layer::Cloud, 2);
                } else if v > 0.4 {
                    put(&mut c, x as i64, y as i64, '·', Layer::Cloud, 2);
                } else if v > 0.2 && n < 0.22 {
                    put(&mut c, x as i64, y as i64, '·', Layer::Dust, 1);
                }
            }
        }
    }

    // The horizon: dashes drawn in from the left while the mark forms, then
    // a slow drift and an accent pulse running right.
    let hy = (H - 1) as i64;
    let reveal = if settled { w } else { (f as usize + 1) * w / CONDENSE as usize };
    let pulse = if settled && !still { Some((f as i64 * 3) % (w as i64 + 30) - 15) } else { None };
    for x in 0..w.min(reveal) {
        let xi = x as i64;
        if pulse.is_some_and(|p| (xi - p).abs() <= 1) {
            put(&mut c, xi, hy, '━', Layer::Horizon, 3);
        } else if (x + f as usize / 2) % 4 != 3 {
            put(&mut c, xi, hy, '─', Layer::Horizon, 3);
        }
    }

    let parts = particles(w);
    for p in &parts {
        let (dx, dy) = (p.dst.0 as i64, p.dst.1 as i64);
        if settled || f > p.arrive {
            put(&mut c, dx, dy, p.ch, Layer::Mark, 8);
            continue;
        }
        if f == p.arrive {
            put(&mut c, dx, dy, p.ch, Layer::Spark, 8);
            continue;
        }
        put(&mut c, dx, dy, '·', Layer::Ghost, 4);
        if f < p.start {
            // Waiting in the cloud: a dense grain.
            put(&mut c, p.src.0.round() as i64, p.src.1.round() as i64, '•', Layer::Cloud, 3);
            continue;
        }
        let span = (p.arrive - p.start) as f32;
        let at = |t: f32| {
            let e = smooth(t);
            (lerp(p.src.0, dx as f32, e).round() as i64, lerp(p.src.1, dy as f32, e).round() as i64)
        };
        let t = (f - p.start) as f32 / span;
        let (hx, hy) = at(t);
        if t > 0.0 {
            let (tx, ty) = at(t - 0.5 / span);
            put(&mut c, tx, ty, '·', Layer::Trace, 5);
        }
        put(&mut c, hx, hy, '•', Layer::Trace, 6);
    }

    // Motes: once settled, three grains at a time drift from the cloud into
    // the mark's right edge, each on its own period.
    if settled && !still && w > x0 + 3 {
        let since = f - CONDENSE;
        for m in 0..3u32 {
            let period = 34 + m * 9;
            let t = since + m * 13;
            let age = t % period;
            const TRAVEL: u32 = 16;
            if age >= TRAVEL {
                continue;
            }
            let hm = h3(m, t / period, 0x3c);
            let y = (MARK_Y + hm as usize % MARK.len()) as f32;
            let sx = x0 as f32 + unit(hash(hm)) * (w - x0) as f32 * 0.5;
            let ex = (INDENT + MARK_W + 1) as f32;
            let pos = |a: f32| lerp(sx, ex, smooth(a / TRAVEL as f32)).round() as i64;
            put(&mut c, pos(age as f32), y as i64, '•', Layer::Trace, 6);
            if age > 0 {
                put(&mut c, pos(age as f32 - 0.6), y as i64, '·', Layer::Trace, 5);
            }
        }
    }
    c
}

/// The glint over the mark at `frame`: 2 its core, 1 its edge, 0 none. A
/// diagonal sweep every 40 frames (~5 s), starting shortly after the mark forms.
fn glint(frame: u32, x: usize, y: usize) -> u8 {
    const FIRST: u32 = CONDENSE + 3;
    if frame < FIRST || !in_mark_box(x, y) {
        return 0;
    }
    let g = (frame - FIRST) % 40;
    if g >= 12 {
        return 0;
    }
    let s = g as i64 * 4 - 4;
    let d = (x - INDENT) as i64 + (y - MARK_Y) as i64 * 2 - s;
    match d.abs() {
        0..=1 => 2,
        2..=3 => 1,
        _ => 0,
    }
}

// ── color ────────────────────────────────────────────────────────────────────

/// A cell's color: truecolor rgb, the 256-color index, bold.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Ink {
    rgb: (u8, u8, u8),
    x256: u8,
    bold: bool,
}

const fn ink(r: u8, g: u8, b: u8, x256: u8, bold: bool) -> Ink {
    Ink { rgb: (r, g, b), x256, bold }
}

struct Inks {
    mark: [Ink; 4],
    glint: [Ink; 2],
    spark: Ink,
    head: Ink,
    tail: Ink,
    cloud_hi: Ink,
    cloud_lo: Ink,
    dust: Ink,
    ghost: Ink,
    horizon: Ink,
    pulse: Ink,
}

/// Silver on a dark terminal: the mark lit from above.
const DARK: Inks = Inks {
    mark: [ink(238, 240, 245, 255, true), ink(212, 215, 224, 253, true), ink(184, 188, 199, 250, true), ink(158, 162, 175, 247, true)],
    glint: [ink(250, 251, 255, 231, true), ink(255, 255, 255, 231, true)],
    spark: ink(206, 232, 255, 189, true),
    head: ink(110, 190, 255, 75, false),
    tail: ink(58, 104, 142, 24, false),
    cloud_hi: ink(170, 174, 186, 249, false),
    cloud_lo: ink(112, 114, 126, 243, false),
    dust: ink(82, 82, 91, 239, false),
    ghost: ink(64, 64, 72, 238, false),
    horizon: ink(56, 56, 64, 237, false),
    pulse: ink(110, 190, 255, 75, false),
};

/// Graphite on a light terminal (`COLORFGBG` says the background is light).
const LIGHT: Inks = Inks {
    mark: [ink(36, 38, 46, 235, true), ink(58, 61, 72, 237, true), ink(82, 86, 99, 239, true), ink(104, 108, 122, 241, true)],
    glint: [ink(44, 120, 200, 32, true), ink(28, 100, 190, 25, true)],
    spark: ink(30, 120, 210, 32, true),
    head: ink(40, 130, 220, 32, false),
    tail: ink(140, 180, 220, 110, false),
    cloud_hi: ink(120, 124, 136, 244, false),
    cloud_lo: ink(165, 168, 178, 248, false),
    dust: ink(196, 196, 204, 251, false),
    ghost: ink(205, 205, 212, 252, false),
    horizon: ink(208, 208, 214, 252, false),
    pulse: ink(40, 130, 220, 32, false),
};

/// `COLORFGBG="15;0"`: foreground;background, background 7 or 15 is light.
fn light_bg() -> bool {
    static LIGHT_BG: OnceLock<bool> = OnceLock::new();
    *LIGHT_BG.get_or_init(|| {
        std::env::var("COLORFGBG")
            .ok()
            .and_then(|v| v.rsplit(';').next().and_then(|b| b.parse::<u8>().ok()))
            .is_some_and(|b| b == 7 || b == 15)
    })
}

fn ink_of(cell: &Cell, x: usize, y: usize, frame: u32, glints: bool, k: &Inks) -> Option<Ink> {
    Some(match cell.layer {
        Layer::Empty => return None,
        Layer::Mark => match if glints { glint(frame, x, y) } else { 0 } {
            0 => k.mark[(y - MARK_Y).min(3)],
            g => k.glint[g as usize - 1],
        },
        Layer::Spark => k.spark,
        Layer::Trace if cell.ch == '•' => k.head,
        Layer::Trace => k.tail,
        Layer::Cloud if cell.ch == '•' => k.cloud_hi,
        Layer::Cloud => k.cloud_lo,
        Layer::Dust => k.dust,
        Layer::Ghost => k.ghost,
        Layer::Horizon if cell.ch == '━' => k.pulse,
        Layer::Horizon => k.horizon,
    })
}

fn sgr_of(i: Ink, caps: &Caps) -> String {
    let b = if i.bold { "1;" } else { "" };
    if caps.truecolor {
        format!("\x1b[0;{b}38;2;{};{};{}m", i.rgb.0, i.rgb.1, i.rgb.2)
    } else {
        format!("\x1b[0;{b}38;5;{}m", i.x256)
    }
}

fn ascii(ch: char) -> char {
    match ch {
        '█' => '#',
        '▀' => '"',
        '▄' => ',',
        '•' => 'o',
        '·' => '.',
        '─' => '-',
        '━' => '=',
        c if c.is_ascii() => c,
        _ => '.',
    }
}

fn paint_rows(cells: &[Vec<Cell>], frame: u32, glints: bool, caps: &Caps) -> Vec<String> {
    let inks = if light_bg() { &LIGHT } else { &DARK };
    cells
        .iter()
        .enumerate()
        .map(|(y, row)| {
            let last = row.iter().rposition(|c| c.layer != Layer::Empty).map_or(0, |i| i + 1);
            let mut s = String::with_capacity(last * 4);
            let mut cur: Option<Ink> = None;
            for (x, cell) in row[..last].iter().enumerate() {
                let ch = if caps.unicode { cell.ch } else { ascii(cell.ch) };
                if caps.color {
                    if let Some(i) = ink_of(cell, x, y, frame, glints, inks) {
                        if cur != Some(i) {
                            s.push_str(&sgr_of(i, caps));
                            cur = Some(i);
                        }
                    }
                }
                s.push(ch);
            }
            if cur.is_some() {
                s.push_str(super::RESET);
            }
            s
        })
        .collect()
}

/// The installer's copy of the band (`ptxp/install.sh` cannot run this
/// code before it has downloaded it): [`INSTALLER_W`] columns, the
/// condensing frames then a calm loop, as plain text install.sh plays.
/// One visual language: a test keeps the copy in install.sh equal to this.
pub const INSTALLER_W: usize = 79;
pub const INSTALLER_FRAMES: u32 = CONDENSE + 24;

/// `I <letter> <r;g;b> <x256> <bold>` per ink (dark terminals), then per
/// frame and row `F <cells>\t<ink letters>` (`.` no ink), and the frozen
/// last frame as `S` rows. Cells are one byte each, the glyphs of
/// [`ascii`] (`#` is `█`, `o` is `•`, …): awk's `substr` counts bytes in
/// mawk and macOS awk, so the installer maps them back. Rows end at their
/// last visible cell.
pub fn installer_frames() -> String {
    let mut inks: Vec<Ink> = Vec::new();
    let mut rows = Vec::new();
    let last_frame = INSTALLER_FRAMES - 1;
    let frames = (0..INSTALLER_FRAMES).map(|f| ('F', f, field(f, INSTALLER_W), true)).chain(std::iter::once(('S', last_frame, still(last_frame, INSTALLER_W), false)));
    for (tag, f, cells, glints) in frames {
        for (y, row) in cells.iter().enumerate() {
            let last = row.iter().rposition(|c| c.layer != Layer::Empty).map_or(0, |i| i + 1);
            let (mut chars, mut ink) = (String::new(), String::new());
            for (x, cell) in row[..last].iter().enumerate() {
                chars.push(ascii(cell.ch));
                match ink_of(cell, x, y, f, glints, &DARK) {
                    None => ink.push('.'),
                    Some(i) => {
                        let at = inks.iter().position(|k| *k == i).unwrap_or_else(|| {
                            inks.push(i);
                            inks.len() - 1
                        });
                        ink.push((b'a' + at as u8) as char);
                    }
                }
            }
            rows.push(format!("{tag} {chars}\t{ink}"));
        }
    }
    let mut out: Vec<String> = inks.iter().enumerate().map(|(i, k)| format!("I {} {};{};{} {} {}", (b'a' + i as u8) as char, k.rgb.0, k.rgb.1, k.rgb.2, k.x256, k.bold as u8)).collect();
    out.extend(rows);
    out.join("\n") + "\n"
}

/// One frame as `BAND_H` printable rows (SGR per tone run, RESET at the end).
pub fn rows(frame: u32, width: usize, caps: &Caps) -> Vec<String> {
    paint_rows(&field(frame, width), frame, true, caps)
}

/// The frozen frame as rows ([`still`]): what the band leaves on screen.
pub fn rows_still(frame: u32, width: usize, caps: &Caps) -> Vec<String> {
    paint_rows(&still(frame, width), frame, false, caps)
}

/// The still mark for plain output and narrow terminals: `PTXP · tagline`.
pub fn wordmark(caps: &Caps) -> String {
    use super::{tint, Tone};
    let dot = super::glyphs_for(caps).dot;
    format!(
        "{}  {} {} {}",
        tint(Tone::Strong, "PTXP", caps),
        tint(Tone::Text, TAGLINE, caps),
        tint(Tone::Faint, dot, caps),
        tint(Tone::Dim, TAGLINE_2, caps)
    )
}

/// The band block as a [`crate::Screen`] and the splash draw it: a row of air,
/// the field, the wordmark aligned with the mark. Narrow: the wordmark only.
pub(crate) fn block(frame: u32, moving: bool, cols: usize, caps: &Caps) -> Vec<String> {
    let indent = " ".repeat(INDENT);
    if cols < MIN_WIDTH || !caps.color {
        return vec![format!("{indent}{}", wordmark(caps))];
    }
    let w = band_width(cols);
    let mut out = vec![String::new()];
    out.extend(if moving { rows(frame, w, caps) } else { rows_still(frame, w, caps) });
    out.push(format!("{indent}{}", wordmark(caps)));
    out
}

/// The splash's band is on screen: the next banner [`crate::Screen`] skips
/// its own instead of drawing the mark twice.
pub(crate) static SPLASHED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The first-run splash: animates the field over `title` for `dur` on
/// stderr (or until a key is pressed), then freezes on the last frame.
/// Plain mode prints the wordmark once and returns at once. Ctrl-C during
/// the splash returns `ErrorKind::Interrupted`.
pub fn splash(title: &str, subtitle: &str, dur: Duration) -> io::Result<()> {
    let caps = *super::caps();
    let tail = |caps: &Caps| {
        let mut t = vec![String::new()];
        if !title.is_empty() {
            t.push(format!("{}{}", " ".repeat(INDENT), super::tint(super::Tone::Strong, title, caps)));
        }
        if !subtitle.is_empty() {
            t.push(format!("{}{}", " ".repeat(INDENT), super::tint(super::Tone::Dim, subtitle, caps)));
        }
        if t.len() > 1 {
            t.push(String::new());
        }
        t
    };
    let cols = super::term::size(2).map_or(caps.width as usize, |s| s.0 as usize);
    if !caps.live() || cols < MIN_WIDTH {
        let mut lines = block(CONDENSE, false, cols, &caps);
        lines.extend(tail(&caps));
        let mut s = lines.join("\n");
        s.push('\n');
        return super::write_err(&s);
    }

    SPLASHED.store(true, std::sync::atomic::Ordering::SeqCst);
    let _raw = if caps.stdin_tty { super::term::Raw::on().ok() } else { None };
    let mut region = super::screen::Region::default();
    let height = super::term::size(2).map_or(24, |s| s.1 as usize);
    let t0 = Instant::now();
    let mut interrupted = false;
    let mut cols = cols;
    let mut f;
    loop {
        f = (t0.elapsed().as_millis() / TICK.as_millis()) as u32;
        region.draw(&block(f, true, cols, &caps), height)?;
        if t0.elapsed() >= dur {
            break;
        }
        let next = TICK.saturating_sub(Duration::from_millis((t0.elapsed().as_millis() % TICK.as_millis()) as u64));
        let wait = next.min(dur.saturating_sub(t0.elapsed()));
        if _raw.is_some() {
            use crossterm::event::{poll, read, Event, KeyCode, KeyEventKind, KeyModifiers};
            if poll(wait)? {
                match read()? {
                    Event::Key(k) if k.kind == KeyEventKind::Press => {
                        interrupted = k.code == KeyCode::Char('c') && k.modifiers.contains(KeyModifiers::CONTROL);
                        break;
                    }
                    Event::Resize(c, _) => cols = c as usize,
                    _ => {}
                }
            }
        } else {
            std::thread::sleep(wait);
        }
    }
    // Freeze on the last frame; a skip lands on the formed mark.
    let mut last = block(f.max(CONDENSE), false, cols, &caps);
    last.extend(tail(&caps));
    region.draw(&last, height)?;
    region.release()?;
    drop(_raw);
    if interrupted {
        return Err(io::Error::new(io::ErrorKind::Interrupted, "interrupted"));
    }
    Ok(())
}
