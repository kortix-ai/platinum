//! The borderless table for stdout results (`ptxp status`, `ptxp tabs`).

use crate::{tint, width, Caps, Tone};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Right,
}

/// A borderless table: a dim header row, columns two spaces apart, the last
/// column free to run long. Plain mode: the same without color.
#[derive(Clone, Debug, Default)]
pub struct Table {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub align: Vec<Align>,
}

impl Table {
    pub fn new<I: IntoIterator<Item = S>, S: Into<String>>(headers: I) -> Table {
        let headers: Vec<String> = headers.into_iter().map(Into::into).collect();
        let align = vec![Align::Left; headers.len()];
        Table { headers, rows: Vec::new(), align }
    }
    pub fn align(mut self, col: usize, a: Align) -> Table {
        if col >= self.align.len() {
            self.align.resize(col + 1, Align::Left);
        }
        self.align[col] = a;
        self
    }
    pub fn row<I: IntoIterator<Item = S>, S: Into<String>>(&mut self, cells: I) -> &mut Table {
        self.rows.push(cells.into_iter().map(Into::into).collect());
        self
    }
    /// Display-width aware (CJK, emoji), cells may carry SGR. No trailing
    /// newline; trailing spaces trimmed.
    pub fn render(&self, caps: &Caps) -> String {
        let cols = self.rows.iter().map(Vec::len).chain([self.headers.len()]).max().unwrap_or(0);
        let mut widths = vec![0usize; cols];
        for r in std::iter::once(&self.headers).chain(&self.rows) {
            for (i, c) in r.iter().enumerate() {
                widths[i] = widths[i].max(width(c));
            }
        }
        let line = |cells: &[String], head: bool| -> String {
            let mut out = String::new();
            for (i, w) in widths.iter().enumerate() {
                let c = cells.get(i).map(String::as_str).unwrap_or("");
                let cw = width(c);
                let right = self.align.get(i) == Some(&Align::Right);
                let last = i + 1 == cols;
                let body = if head { tint(Tone::Dim, c, caps) } else { c.to_string() };
                if i > 0 {
                    out.push_str("  ");
                }
                if right {
                    out.push_str(&" ".repeat(w - cw));
                    out.push_str(&body);
                } else {
                    out.push_str(&body);
                    if !last {
                        out.push_str(&" ".repeat(w - cw));
                    }
                }
            }
            // The 2-column gutter every screen has.
            format!("  {}", out.trim_end())
        };
        let mut lines = Vec::with_capacity(self.rows.len() + 1);
        if !self.headers.is_empty() {
            lines.push(line(&self.headers, true));
        }
        for r in &self.rows {
            lines.push(line(r, false));
        }
        lines.join("\n")
    }
}
