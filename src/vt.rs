//! Kavex's view of a core terminal: libghostty-vt fed with the relayed bytes,
//! read back as frames to draw, and asked to encode keys and mouse input.

mod note_marks;
mod program_selection;

use ghostty_sys::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::ffi::c_void;
use std::rc::Rc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Default)]
pub struct Rgb(pub u8, pub u8, pub u8);

impl From<GhosttyColorRgb> for Rgb {
    fn from(c: GhosttyColorRgb) -> Self {
        Rgb(c.r, c.g, c.b)
    }
}

impl Rgb {
    /// WCAG relative luminance.
    fn luminance(self) -> f32 {
        let ch = |v: u8| {
            let v = v as f32 / 255.0;
            if v <= 0.03928 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
        };
        0.2126 * ch(self.0) + 0.7152 * ch(self.1) + 0.0722 * ch(self.2)
    }
}

fn contrast(a: Rgb, b: Rgb) -> f32 {
    let (x, y) = (a.luminance(), b.luminance());
    (x.max(y) + 0.05) / (x.min(y) + 0.05)
}

/// Ghostty's graphics ranges retain intentional low contrast, as do our sprites.
fn preserves_graphics_color(text: &str) -> bool {
    crate::sprites::is_sprite(text)
        || text.chars().next().is_some_and(|c| matches!(c as u32,
            0x2500..=0x259f | 0xe0b0..=0xe0d7 | 0x1fb00..=0x1fbff | 0x1cc00..=0x1cebf))
}

/// `fg`, or near-white / near-black when it would vanish into `bg`.
fn readable(fg: Rgb, bg: Rgb, minimum: f32) -> Rgb {
    if minimum <= 1.0 || contrast(fg, bg) >= minimum {
        return fg;
    }
    let (light, dark) = (Rgb(0xf2, 0xf2, 0xf4), Rgb(0x1b, 0x1b, 0x1e));
    if contrast(light, bg) >= contrast(dark, bg) { light } else { dark }
}

#[derive(Clone, PartialEq)]
pub struct Theme {
    pub fg: Rgb,
    pub bg: Rgb,
    pub cursor: Rgb,
    pub selection_bg: Rgb,
    /// What an agent's input and the person's messages to it are drawn on, if the theme has it.
    pub agent_bar: Option<Rgb>,
    pub palette16: [Rgb; 16],
    pub minimum_contrast: f32,
}

/// The terminal colors from settings.json's theme.
pub fn theme() -> Theme {
    crate::settings::vt_theme()
}

/// A bar an agent paints behind the person's words and its input: a plain gray near the terminal's
/// background. Agents work it out for themselves and most have no setting for it, and it's as
/// loud as the selection on a dark theme. One that can't learn the terminal's colors works it out
/// for a black one (Codex on Windows paints #2b2b2b on the light theme too). Colored bars, such as
/// diffs, aren't this.
fn is_agent_bar(bg: Rgb, terminal: Rgb) -> bool {
    let (r, g, b) = (i16::from(bg.0), i16::from(bg.1), i16::from(bg.2));
    let near = |base: i16| (16..=64).contains(&(r - base).abs());
    // On light terminals Codex darkens the background by 4% for input, but only 2% for
    // submitted messages. Match that subtler tint exactly, including warm terminal colors.
    let history = |channel| (u16::from(channel) * 98 / 100) as u8;
    let light_tint = terminal.0 >= 128
        && ((6..16).contains(&(i16::from(terminal.0) - r)) || bg == Rgb(history(terminal.0), history(terminal.1), history(terminal.2)));
    // Old cells can retain a tint from the light palette or a white terminal after switching themes.
    let cached_light = bg != terminal
        && matches!(bg, Rgb(249, 249, 249) | Rgb(245, 245, 245) | Rgb(238, 238, 238) | Rgb(236, 235, 231));
    // A Codex that was told a dark terminal (the core's colors before any view attached, or a
    // One Dark style bluish black) blends its bar up to about #4a4d54. On a light terminal no
    // agent paints a dark neutral fill of its own, so any of them up to #606060 is that bar.
    let dark_guess = terminal.0 >= 128 && (16..=96).contains(&r);
    r.max(g).max(b) - r.min(g).min(b) <= 12 && (near(i16::from(terminal.0)) || near(0) || light_tint || cached_light || dark_guess)
}

// The terminal program may have chosen white ink for its original dark bar. When Kavex
// replaces the paper it also supplies the neutral ink. Colored command tokens keep their hue.
fn agent_bar_ink(ink: Rgb, theme_fg: Rgb) -> Rgb {
    if neutral_ink(ink) { theme_fg } else { ink }
}

fn neutral_ink(Rgb(r, g, b): Rgb) -> bool {
    r.max(g).max(b) - r.min(g).min(b) <= 12
}

// Claude and Codex can echo a prompt with no background at all. Only recognize their
// gutter marker followed by whitespace; ordinary output, shell prompts and quotes keep their ink.
fn plain_agent_prompt(row: &[Cell], bg: Rgb, selection: Option<(u16, u16)>) -> bool {
    let Some(i) = row.iter().take(3).position(|c| !c.text.trim().is_empty()) else { return false };
    let marker = &row[i];
    matches!(marker.text.as_str(), "❯" | "›")
        && (selection.is_some_and(|(start, end)| (start..=end).contains(&(i as u16)))
            || ((marker.bg.is_none() || marker.bg == Some(bg)) && (marker.text == "›" || neutral_ink(marker.fg))))
        && row.get(i + 1).is_some_and(|c| c.text.trim().is_empty())
}

/// The columns a row's rule covers, when a rule (`─`) across most of the row is all it holds.
fn rule(row: &[Cell]) -> Option<(usize, usize)> {
    let from = row.iter().position(|c| !c.text.trim().is_empty())?;
    let to = row.iter().rposition(|c| !c.text.trim().is_empty())? + 1;
    let ruled = row[from..to].iter().all(|c| c.text == "─" && c.bg.is_none());
    (ruled && to - from >= 8 && 2 * (to - from) >= row.len()).then_some((from, to))
}

fn has_input_marker(row: &[Cell]) -> bool {
    row.iter().find(|c| !c.text.trim().is_empty())
        .is_some_and(|c| matches!(c.text.as_str(), ">" | "❯" | "›"))
}

/// Agents that put their input between two rules (Claude Code, Antigravity) get the bar the
/// others paint. Antigravity can draw another ruled section for a running command below its input.
/// `kept`: last frame's rows as read and as drawn, so a row that didn't change stays the same `Rc`.
/// Returns this frame's, for the next.
fn bar_between_rules(rows: &mut [Rc<Vec<Cell>>], color: Rgb, fg: Rgb, cursor_y: Option<usize>, kept: &[(Rc<Vec<Cell>>, Rc<Vec<Cell>>)]) -> Vec<(Rc<Vec<Cell>>, Rc<Vec<Cell>>)> {
    let rules: Vec<(usize, (usize, usize))> = rows.iter().enumerate().filter_map(|(y, row)| rule(row).map(|r| (y, r))).collect();
    let input = rules.windows(2).filter(|pair| {
        let ((top, (left, right)), (bottom, (lo, hi))) = (pair[0], pair[1]);
        bottom - top >= 2 && left.abs_diff(lo) <= 1 && right.abs_diff(hi) <= 1
    }).max_by_key(|pair| {
        let (top, bottom) = (pair[0].0, pair[1].0);
        let prompt = has_input_marker(&rows[top + 1]);
        // Prefer the live prompt. With the cursor hidden, its marker still distinguishes
        // the input from the status below. Ties keep the lowest matching pair.
        (prompt, cursor_y.is_some_and(|y| top < y && y < bottom))
    });
    let Some(&[(top, (from, to)), (bottom, (from_below, to_below))]) = input else {
        return Vec::new();
    };
    let (from, to) = (from.min(from_below), to.max(to_below));
    let mut drawn = Vec::with_capacity(bottom - top + 1);
    for (y, row) in rows.iter_mut().enumerate().take(bottom + 1).skip(top) {
        let read = row.clone();
        let made = match kept.iter().find(|(was, _)| Rc::ptr_eq(was, &read)) {
            Some((_, made)) => made.clone(),
            None => {
                let mut cells = (*read).clone();
                let end = to.min(cells.len());
                for c in &mut cells[from.min(end)..end] {
                    if y == top || y == bottom {
                        c.text.clear();
                    }
                    // A cell with its own color (the cursor, the selection) keeps it, inside the bar.
                    if c.bg.is_none() {
                        (c.bg, c.bar) = (Some(color), true);
                        c.fg = agent_bar_ink(c.fg, fg);
                    }
                }
                Rc::new(cells)
            }
        };
        *row = made.clone();
        drawn.push((read, made));
    }
    drawn
}

/// Inline UTF-8 cell text: up to 22 bytes on the stack (covers ASCII, box
/// drawing, CJK, and nearly all grapheme clusters without heap allocation),
/// spilling to `Box<str>` only for longer multi-codepoint clusters.
#[derive(Clone, Debug)]
pub enum CellText {
    Inline { len: u8, buf: [u8; 22] },
    Heap(Box<str>),
}

impl Default for CellText {
    #[inline]
    fn default() -> Self {
        Self::Inline { len: 0, buf: [0; 22] }
    }
}

impl CellText {
    #[inline]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Inline { len, buf } => std::str::from_utf8(&buf[..*len as usize]).unwrap_or(""),
            Self::Heap(s) => s,
        }
    }

    #[inline]
    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn from_codepoints(cps: &[u32]) -> Self {
        let mut buf = [0u8; 22];
        let mut len = 0usize;
        let mut heap: Option<String> = None;
        for &cp in cps {
            let Some(c) = char::from_u32(cp) else { continue };
            if let Some(s) = &mut heap {
                s.push(c);
                continue;
            }
            let n = c.len_utf8();
            if len + n <= buf.len() {
                c.encode_utf8(&mut buf[len..len + n]);
                len += n;
            } else {
                let mut s = String::with_capacity(len + n + 8);
                s.push_str(std::str::from_utf8(&buf[..len]).unwrap_or(""));
                s.push(c);
                heap = Some(s);
            }
        }
        match heap {
            Some(s) => Self::Heap(s.into_boxed_str()),
            None => Self::Inline { len: len as u8, buf },
        }
    }
}

impl std::ops::Deref for CellText {
    type Target = str;
    #[inline]
    fn deref(&self) -> &str {
        self.as_str()
    }
}

impl AsRef<str> for CellText {
    #[inline]
    fn as_ref(&self) -> &str {
        self.as_str()
    }
}

impl PartialEq for CellText {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.as_str() == other.as_str()
    }
}

impl Eq for CellText {}

impl PartialEq<&str> for CellText {
    #[inline]
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

impl PartialEq<str> for CellText {
    #[inline]
    fn eq(&self, other: &str) -> bool {
        self.as_str() == other
    }
}

impl PartialEq<String> for CellText {
    #[inline]
    fn eq(&self, other: &String) -> bool {
        self.as_str() == other.as_str()
    }
}

impl std::hash::Hash for CellText {
    #[inline]
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.as_str().hash(state);
    }
}

impl From<&str> for CellText {
    fn from(s: &str) -> Self {
        if s.len() <= 22 {
            let mut buf = [0u8; 22];
            buf[..s.len()].copy_from_slice(s.as_bytes());
            Self::Inline { len: s.len() as u8, buf }
        } else {
            Self::Heap(s.into())
        }
    }
}

impl From<String> for CellText {
    fn from(s: String) -> Self {
        if s.len() <= 22 {
            Self::from(s.as_str())
        } else {
            Self::Heap(s.into_boxed_str())
        }
    }
}

impl From<char> for CellText {
    fn from(c: char) -> Self {
        let mut buf = [0u8; 22];
        let len = c.encode_utf8(&mut buf).len() as u8;
        Self::Inline { len, buf }
    }
}

#[derive(Clone, Default, PartialEq, Eq, Hash)]
pub struct Cell {
    /// Empty for blank cells and for the tail half of a wide character.
    pub text: CellText,
    pub fg: Rgb,
    pub bg: Option<Rgb>,
    /// Part of an agent's bar, painted as one rounded shape rather than cell by cell.
    pub bar: bool,
    pub bold: bool,
    pub italic: bool,
    pub faint: bool,
    pub underline: bool,
    pub strike: bool,
    pub wide: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CursorShape {
    Block,
    Bar,
    Underline,
    Hollow,
}

#[derive(Clone, Copy)]
pub struct Cursor {
    pub x: u16,
    pub y: u16,
    pub shape: CursorShape,
    pub color: Rgb,
}

pub struct Frame {
    /// A row that didn't change since the last frame is the same `Rc`.
    pub rows: Vec<Rc<Vec<Cell>>>,
    /// Whether each row's text carries on in the next.
    pub wraps: Vec<bool>,
    /// Inclusive column bounds for each selected viewport row.
    selection: Spans,
    /// Every row changed (output scrolled, a resize, new colors): none is kept.
    pub all: bool,
    pub cursor: Option<Cursor>,
    /// The cursor's cell even when the program hides it (agents draw their
    /// own): where input methods put their candidate window.
    pub cursor_cell: Option<(u16, u16)>,
    pub bg: Rgb,
}

/// The live input and status rows that stay in place while the history above moves.
struct AgentInput {
    top: usize,
    rows: Vec<Rc<Vec<Cell>>>,
    wraps: Vec<bool>,
    cursor: Option<Cursor>,
    cursor_cell: Option<(u16, u16)>,
}

impl AgentInput {
    fn from_live(mut frame: Frame, top_rule: Option<&Rc<Vec<Cell>>>) -> Option<Self> {
        let (_, y) = frame.cursor_cell?;
        let y = usize::from(y);
        // Leave room to read history, even when the agent opens a tall editor.
        let first = frame.rows.len().div_ceil(2);
        let has_bar = |row: usize| frame.rows[row].iter().any(|cell| cell.bar);
        let top = if (first..frame.rows.len()).contains(&y) && (has_bar(y) || frame.cursor.is_some()) {
            let in_bar = has_bar(y);
            (first..y).rev()
                .take_while(|&row| (in_bar && has_bar(row)) || frame.wraps[row])
                .last()
                .unwrap_or(y)
        } else {
            // Some agents paint their own cursor and park the terminal's elsewhere.
            // A marked prompt between rules still identifies their input.
            let top_rule = top_rule?;
            let top = frame.rows.iter().enumerate().skip(first)
                .find(|(_, row)| Rc::ptr_eq(row, top_rule))?.0;
            if !has_input_marker(frame.rows.get(top + 1)?) {
                return None;
            }
            top
        };
        Some(Self {
            top,
            rows: frame.rows.split_off(top),
            wraps: frame.wraps.split_off(top),
            cursor: frame.cursor.filter(|c| usize::from(c.y) >= top),
            cursor_cell: frame.cursor_cell.filter(|&(_, row)| usize::from(row) >= top),
        })
    }

    fn pin(&self, frame: &mut Frame) {
        // A synchronized resize can leave the previous frame in view for a moment.
        if frame.rows.len() != self.top + self.rows.len() {
            return;
        }
        frame.rows[self.top..].clone_from_slice(&self.rows);
        frame.wraps[self.top..].copy_from_slice(&self.wraps);
        frame.wraps[self.top - 1] = false;
        frame.cursor = self.cursor;
        frame.cursor_cell = self.cursor_cell;
    }
}

/// Holds what the terminal's callbacks write into; boxed so its address is stable.
struct Shared {
    state: GhosttyRenderState,
    held_since: Option<Instant>,
    title_changed: bool,
    /// Replies the terminal writes back to the program (e.g. kitty graphics acks).
    replies: Vec<u8>,
    clipboard_write: bool,
    clipboard: [Option<String>; 2],
}

/// One kitty graphics image on screen, in cells of the viewport.
#[derive(Clone, Debug, PartialEq)]
pub struct Placement {
    pub image: u32,
    /// Changes whenever the image's pixels do (cache key).
    pub generation: u64,
    pub col: i32,
    pub row: i32,
    pub width: u32,
    pub height: u32,
    pub source: [u32; 4],
    pub offset: [u32; 2],
    /// Placeholder geometry uses integer cells; the view may use fractional cells.
    pub cell_pixels: Option<[u32; 2]>,
    pub z: i32,
}

impl Placement {
    pub fn pixel_geometry(&self, cell_width: f32, cell_height: f32) -> [f32; 4] {
        let [sx, sy] = self.cell_pixels.map_or([1.0, 1.0], |[w, h]| [cell_width / w as f32, cell_height / h as f32]);
        [
            self.col as f32 * cell_width + self.offset[0] as f32 * sx,
            self.row as f32 * cell_height + self.offset[1] as f32 * sy,
            self.width as f32 * sx,
            self.height as f32 * sy,
        ]
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KittyVirtualPlacementSpec {
    image_id: u32,
    placement_id: u32,
    columns: u32,
    rows: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KittyVirtualCell {
    x: u16,
    y: u16,
    image_id_low: u32,
    image_id_high: Option<u32>,
    placement_id: u32,
    row: Option<u32>,
    col: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KittyVirtualRun {
    x: u16,
    y: u16,
    image_id_low: u32,
    image_id_high: Option<u32>,
    placement_id: u32,
    row: u32,
    col: u32,
    width: u32,
}

static KITTY_PLACEHOLDER_DIACRITICS: OnceLock<HashMap<u32, u32>> = OnceLock::new();

fn kitty_virtual_cell(x: u16, y: u16, grid_ref: &GhosttyGridRef) -> Option<KittyVirtualCell> {
    let mut graphemes = vec![0u32; 4];
    let mut len = 0;
    let mut style = GhosttyStyle { size: std::mem::size_of::<GhosttyStyle>(), ..Default::default() };
    unsafe {
        let result = ghostty_grid_ref_graphemes(grid_ref, graphemes.as_mut_ptr(), graphemes.len(), &mut len);
        if result == GHOSTTY_OUT_OF_SPACE {
            graphemes.resize(len, 0);
            if ghostty_grid_ref_graphemes(grid_ref, graphemes.as_mut_ptr(), graphemes.len(), &mut len) != GHOSTTY_SUCCESS {
                return None;
            }
        } else if result != GHOSTTY_SUCCESS {
            return None;
        }
        if len == 0 || graphemes[0] != 0x10eeee {
            return None;
        }
        if ghostty_grid_ref_style(grid_ref, &mut style) != GHOSTTY_SUCCESS {
            return None;
        }
    }
    graphemes.truncate(len);
    Some(KittyVirtualCell {
        x,
        y,
        image_id_low: kitty_placeholder_color_to_id(style.fg_color),
        image_id_high: graphemes.get(3).and_then(|c| kitty_placeholder_diacritic_index(*c)).filter(|high| *high <= 255),
        placement_id: kitty_placeholder_color_to_id(style.underline_color),
        row: graphemes.get(1).and_then(|c| kitty_placeholder_diacritic_index(*c)),
        col: graphemes.get(2).and_then(|c| kitty_placeholder_diacritic_index(*c)),
    })
}

fn kitty_placeholder_color_to_id(color: GhosttyStyleColor) -> u32 {
    unsafe {
        match color.tag {
            GHOSTTY_STYLE_COLOR_PALETTE => u32::from(color.value.palette),
            GHOSTTY_STYLE_COLOR_RGB => {
                let rgb = color.value.rgb;
                (u32::from(rgb.r) << 16) | (u32::from(rgb.g) << 8) | u32::from(rgb.b)
            }
            _ => 0,
        }
    }
}

fn kitty_virtual_placement_geometry(
    run: KittyVirtualRun,
    spec: KittyVirtualPlacementSpec,
    image_width: u32,
    image_height: u32,
    cell_width: u32,
    cell_height: u32,
    generation: u64,
) -> Option<Placement> {
    if image_width == 0 || image_height == 0 {
        return None;
    }
    let cols = if spec.columns == 0 { image_width.div_ceil(cell_width) } else { spec.columns };
    let rows = if spec.rows == 0 { image_height.div_ceil(cell_height) } else { spec.rows };
    if run.col >= cols || run.row >= rows {
        return None;
    }
    let (grid_width, grid_height) = (f64::from(cols) * f64::from(cell_width), f64::from(rows) * f64::from(cell_height));
    let scale = (grid_width / f64::from(image_width)).min(grid_height / f64::from(image_height));
    let (image_left, image_top) = ((grid_width - f64::from(image_width) * scale) / 2.0, (grid_height - f64::from(image_height) * scale) / 2.0);
    let (left, top) = (f64::from(run.col) * f64::from(cell_width), f64::from(run.row) * f64::from(cell_height));
    let (right, bottom) = (f64::from((run.col + run.width).min(cols)) * f64::from(cell_width), top + f64::from(cell_height));
    let (x0, y0) = (left.max(image_left), top.max(image_top));
    let (x1, y1) = (right.min(image_left + f64::from(image_width) * scale), bottom.min(image_top + f64::from(image_height) * scale));
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let sx0 = (((x0 - image_left) / scale).round() as u32).min(image_width - 1);
    let sy0 = (((y0 - image_top) / scale).round() as u32).min(image_height - 1);
    let sx1 = (((x1 - image_left) / scale).round() as u32).clamp(sx0 + 1, image_width);
    let sy1 = (((y1 - image_top) / scale).round() as u32).clamp(sy0 + 1, image_height);
    // Round shared edges, not slice lengths, so neighboring runs meet exactly.
    let width = (x1.round() - x0.round()) as u32;
    let height = (y1.round() - y0.round()) as u32;
    if width == 0 || height == 0 {
        return None;
    }
    Some(Placement {
        image: spec.image_id,
        generation,
        col: i32::from(run.x),
        row: i32::from(run.y),
        width,
        height,
        source: [sx0, sy0, sx1 - sx0, sy1 - sy0],
        offset: [(x0.round() - left) as u32, (y0.round() - top) as u32],
        cell_pixels: Some([cell_width, cell_height]),
        // Ghostty gives placeholder images a fixed layer, ignoring the virtual placement's z.
        z: -1,
    })
}

fn kitty_placeholder_diacritic_index(codepoint: u32) -> Option<u32> {
    let map = KITTY_PLACEHOLDER_DIACRITICS.get_or_init(|| {
        // Reuse Ghostty's vendored table so Kavex decodes the same placeholder
        // row/column diacritics that libghostty accepts.
        let source =
            include_str!("../vendor/ghostty/src/terminal/kitty/graphics_unicode.zig");
        let mut map = HashMap::new();
        let mut in_table = false;
        for line in source.lines() {
            let line = line.trim();
            if line.starts_with("const diacritics:") {
                in_table = true;
                continue;
            }
            if !in_table {
                continue;
            }
            if line == "};" {
                break;
            }
            let Some(hex) = line
                .strip_prefix("0x")
                .and_then(|value| value.strip_suffix(','))
            else {
                continue;
            };
            if let Ok(value) = u32::from_str_radix(hex, 16) {
                map.insert(value, map.len() as u32);
            }
        }
        map
    });
    map.get(&codepoint).copied()
}


impl KittyVirtualRun {
    fn from_cell(cell: KittyVirtualCell) -> Self {
        Self {
            x: cell.x,
            y: cell.y,
            image_id_low: cell.image_id_low,
            image_id_high: cell.image_id_high,
            placement_id: cell.placement_id,
            row: cell.row.unwrap_or(0),
            col: cell.col.unwrap_or(0),
            width: 1,
        }
    }

    fn append(&mut self, cell: KittyVirtualCell) -> bool {
        if self.image_id_low != cell.image_id_low
            || self.placement_id != cell.placement_id
            || cell.row.is_some_and(|row| row != self.row)
            || cell.col.is_some_and(|col| col != self.col + self.width)
            || cell
                .image_id_high
                .is_some_and(|high| Some(high) != self.image_id_high)
        {
            return false;
        }
        self.width += 1;
        true
    }

    fn image_id(self) -> u32 {
        self.image_id_low | (self.image_id_high.unwrap_or(0) << 24)
    }

}

unsafe extern "C" fn on_write_pty(_t: GhosttyTerminal, userdata: *mut c_void, data: *const u8, len: usize) {
    let shared = unsafe { &mut *(userdata as *mut Shared) };
    if !data.is_null() && len > 0 {
        shared.replies.extend_from_slice(unsafe { std::slice::from_raw_parts(data, len) });
    }
}

const MAX_CLIPBOARD_BYTES: usize = 1 << 20;

unsafe extern "C" fn on_clipboard_write(_t: GhosttyTerminal, userdata: *mut c_void, request: *const GhosttyClipboardWrite) {
    let shared = unsafe { &mut *(userdata as *mut Shared) };
    let request = unsafe { &*request };
    if !shared.clipboard_write || request.size < std::mem::size_of::<GhosttyClipboardWrite>() {
        return;
    }
    let slot = match request.location {
        GHOSTTY_CLIPBOARD_LOCATION_STANDARD => 0,
        GHOSTTY_CLIPBOARD_LOCATION_PRIMARY if cfg!(target_os = "linux") => 1,
        _ => return,
    };
    let text = if request.contents_len == 0 {
        ""
    } else {
        if request.contents_len != 1 || request.contents.is_null() {
            return;
        }
        let content = unsafe { &*request.contents };
        if content.mime.ptr.is_null() || content.data.len > MAX_CLIPBOARD_BYTES {
            return;
        }
        let mime = unsafe { std::slice::from_raw_parts(content.mime.ptr, content.mime.len) };
        if mime != b"text/plain" {
            return;
        }
        let bytes = if content.data.len == 0 {
            &[][..]
        } else if content.data.ptr.is_null() {
            return;
        } else {
            unsafe { std::slice::from_raw_parts(content.data.ptr, content.data.len) }
        };
        let Ok(text) = std::str::from_utf8(bytes) else { return };
        text
    };
    // Keep only the last write per destination, bounding a whole output batch.
    shared.clipboard[slot] = Some(text.to_owned());
    if let Some(reply) = request.reply {
        let result = GhosttyClipboardWriteReply {
            size: std::mem::size_of::<GhosttyClipboardWriteReply>(),
            result: GHOSTTY_CLIPBOARD_WRITE_RESULT_SUCCESS,
            remember: false,
        };
        unsafe { reply(request, &result) };
    }
}

/// PNG decoding for kitty graphics (libghostty-vt leaves it to the embedder).
unsafe extern "C" fn decode_png(_ud: *mut c_void, alloc: *const GhosttyAllocator, data: *const u8, len: usize, out: *mut GhosttySysImage) -> bool {
    let bytes = unsafe { std::slice::from_raw_parts(data, len) };
    let mut decoder = png::Decoder::new(bytes);
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16 | png::Transformations::ALPHA);
    let Ok(mut reader) = decoder.read_info() else { return false };
    let mut buf = vec![0; reader.output_buffer_size()];
    let Ok(info) = reader.next_frame(&mut buf) else { return false };
    let (w, h) = (info.width, info.height);
    let rgba: Vec<u8> = match info.color_type {
        png::ColorType::Rgba => buf[..info.buffer_size()].to_vec(),
        png::ColorType::GrayscaleAlpha => buf[..info.buffer_size()].chunks(2).flat_map(|p| [p[0], p[0], p[0], p[1]]).collect(),
        png::ColorType::Rgb => buf[..info.buffer_size()].chunks(3).flat_map(|p| [p[0], p[1], p[2], 255]).collect(),
        png::ColorType::Grayscale => buf[..info.buffer_size()].iter().flat_map(|g| [*g, *g, *g, 255]).collect(),
        _ => return false,
    };
    let ptr = unsafe { ghostty_alloc(alloc, rgba.len()) };
    if ptr.is_null() {
        return false;
    }
    unsafe {
        std::ptr::copy_nonoverlapping(rgba.as_ptr(), ptr, rgba.len());
        *out = GhosttySysImage { width: w, height: h, data: ptr, data_len: rgba.len() };
    }
    true
}

fn install_png_decoder() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| unsafe {
        let f: GhosttySysDecodePngFn = Some(decode_png);
        ghostty_sys_set(GHOSTTY_SYS_OPT_DECODE_PNG, std::mem::transmute::<GhosttySysDecodePngFn, *const c_void>(f));
    });
}

#[derive(Clone)]
struct CachedRow {
    cells: Rc<Vec<Cell>>,
    selection: Option<(u16, u16)>,
    continued_prompt: bool,
    plain_prompt: bool,
}

pub struct Vt {
    term: GhosttyTerminal,
    shared: Box<Shared>,
    rows_it: GhosttyRenderStateRowIterator,
    cells: GhosttyRenderStateRowCells,
    keys: GhosttyKeyEncoder,
    key_event: GhosttyKeyEvent,
    mouse: GhosttyMouseEncoder,
    mouse_event: GhosttyMouseEvent,
    last_mouse_report: Vec<u8>,
    pub cols: u16,
    pub rows: u16,
    theme: Theme,
    /// The built-in 256-color palette, which the theme's 16 colors override.
    base_palette: [GhosttyColorRgb; 256],
    /// Ghostty's own click/double-click/triple-click/drag selection logic.
    gesture: GhosttySelectionGesture,
    press: GhosttySelectionGestureEvent,
    drag: GhosttySelectionGestureEvent,
    release: GhosttySelectionGestureEvent,
    program_selection: Option<program_selection::Selection>,
    note_marks: note_marks::Marks,
    /// The cursor, the kitty images and the colors as last drawn: changes to
    /// them don't mark the render state dirty.
    drawn: (CursorKey, u64, u64),
    /// The rows read last frame by libghostty's row id, with their selection:
    /// one that isn't dirty is the same row and isn't read again.
    seen: HashMap<[u64; 2], CachedRow>,
    agent: bool,
    agent_input: Option<AgentInput>,
    agent_input_dirty: bool,
    /// The rows an agent's ruled input took last frame, as read and as drawn (`bar_between_rules`).
    ruled: Vec<(Rc<Vec<Cell>>, Rc<Vec<Cell>>)>,
    /// The width and colors they were read with: a change reads every row.
    seen_with: (u16, u64),
    placements_cache: RefCell<Option<Vec<Placement>>>,
    /// Whether the program wants win32 key events (Ghostty doesn't track it).
    pub win32: crate::win32_keys::Win32Input,
}

/// What of the cursor a frame shows: (on screen, x, y, visible, style).
type CursorKey = (bool, u16, u16, bool, i32);

/// Where a link shows: (viewport row, first column, last column) per row.
pub type Spans = Vec<(u16, u16, u16)>;

/// A link found in the terminal: what it says, and where it shows.
#[derive(Clone, Debug, PartialEq)]
pub struct LinkHit {
    pub target: String,
    pub spans: Spans,
}

fn hyperlink_uri(r: &GhosttyGridRef) -> Option<String> {
    let mut len = 0usize;
    let mut buf = vec![0u8; 512];
    let mut res = unsafe { ghostty_grid_ref_hyperlink_uri(r, buf.as_mut_ptr(), buf.len(), &mut len) };
    if res == GHOSTTY_OUT_OF_SPACE {
        buf.resize(len, 0);
        res = unsafe { ghostty_grid_ref_hyperlink_uri(r, buf.as_mut_ptr(), buf.len(), &mut len) };
    }
    (res == GHOSTTY_SUCCESS && len > 0).then(|| String::from_utf8_lossy(&buf[..len]).into_owned())
}

#[derive(Clone, Copy)]
pub enum Select {
    Press,
    Drag,
    Release,
}

fn ok(r: GhosttyResult, what: &str) {
    assert!(r == GHOSTTY_SUCCESS, "{what} failed: {r}");
}

unsafe extern "C" fn on_render_hold(_t: GhosttyTerminal, userdata: *mut c_void, held: bool) {
    let shared = unsafe { &mut *(userdata as *mut Shared) };
    if held {
        // Capture the finished frame the program wants on screen before it redraws.
        unsafe { ghostty_render_state_update(shared.state, _t) };
        shared.held_since = Some(Instant::now());
    } else {
        shared.held_since = None;
    }
}

unsafe extern "C" fn on_title(_t: GhosttyTerminal, userdata: *mut c_void) {
    let shared = unsafe { &mut *(userdata as *mut Shared) };
    shared.title_changed = true;
}

const SYNC_OUTPUT: GhosttyMode = 2026;
const BRACKETED_PASTE: GhosttyMode = 2004;
const MAX_HOLD: Duration = Duration::from_millis(1000);
const SCROLLBACK_MAX_LINES: usize = 10_000;
// Bound memory per terminal; wide or heavily styled rows may hit this first.
const SCROLLBACK_MAX_BYTES: usize = 10_000_000;
/// Units per pixel for selection gestures (see `select`).
const SUBPIXEL: f32 = 64.0;

impl Vt {
    pub fn new(cols: u16, rows: u16) -> Vt {
        unsafe {
            let mut term = std::ptr::null_mut();
            ok(ghostty_terminal_new(std::ptr::null(), &mut term, cols.max(1), rows.max(1)), "terminal_new");
            let mut state = std::ptr::null_mut();
            ok(ghostty_render_state_new(std::ptr::null(), &mut state), "render_state_new");
            let mut rows_it = std::ptr::null_mut();
            ok(ghostty_render_state_row_iterator_new(std::ptr::null(), &mut rows_it), "row_iterator_new");
            let mut cells = std::ptr::null_mut();
            ok(ghostty_render_state_row_cells_new(std::ptr::null(), &mut cells), "row_cells_new");
            let mut keys = std::ptr::null_mut();
            ok(ghostty_key_encoder_new(std::ptr::null(), &mut keys), "key_encoder_new");
            let mut key_event = std::ptr::null_mut();
            ok(ghostty_key_event_new(std::ptr::null(), &mut key_event), "key_event_new");
            let mut mouse = std::ptr::null_mut();
            ok(ghostty_mouse_encoder_new(std::ptr::null(), &mut mouse), "mouse_encoder_new");
            let mut mouse_event = std::ptr::null_mut();
            ok(ghostty_mouse_event_new(std::ptr::null(), &mut mouse_event), "mouse_event_new");

            install_png_decoder();
            let mut shared = Box::new(Shared { state, held_since: None, title_changed: false, replies: Vec::new(), clipboard_write: true, clipboard: [None, None] });
            let ud = &mut *shared as *mut Shared as *const c_void;
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_USERDATA, ud);
            let hold: GhosttyTerminalRenderHoldFn = Some(on_render_hold);
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_RENDER_HOLD, std::mem::transmute(hold));
            let title: GhosttyTerminalTitleChangedFn = Some(on_title);
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_TITLE_CHANGED, std::mem::transmute(title));
            let write: GhosttyTerminalWritePtyFn = Some(on_write_pty);
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_WRITE_PTY, std::mem::transmute(write));
            let clipboard: GhosttyTerminalClipboardWriteFn = Some(on_clipboard_write);
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE, std::mem::transmute::<GhosttyTerminalClipboardWriteFn, *const c_void>(clipboard));
            let max_clipboard: usize = MAX_CLIPBOARD_BYTES;
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_CLIPBOARD_WRITE_MAX_BYTES, &max_clipboard as *const _ as *const c_void);
            // No read callback: programs can never read the local clipboard.
            let images: u64 = 128 << 20;
            ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_KITTY_IMAGE_STORAGE_LIMIT, &images as *const _ as *const c_void);

            ghostty_render_state_update(state, term);
            let mut colors = GhosttyRenderStateColors { size: std::mem::size_of::<GhosttyRenderStateColors>(), ..Default::default() };
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLORS, &mut colors as *mut _ as *mut c_void);

            ok(ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_BYTES, &SCROLLBACK_MAX_BYTES as *const _ as *const c_void), "scrollback_max_bytes");
            ok(ghostty_terminal_set(term, GHOSTTY_TERMINAL_OPT_SCROLLBACK_MAX_LINES, &SCROLLBACK_MAX_LINES as *const _ as *const c_void), "scrollback_max_lines");

            let mut gesture = std::ptr::null_mut();
            ok(ghostty_selection_gesture_new(std::ptr::null(), &mut gesture), "selection_gesture_new");
            let ev = |t| {
                let mut e = std::ptr::null_mut();
                ok(ghostty_selection_gesture_event_new(std::ptr::null(), &mut e, t), "gesture_event_new");
                e
            };
            let (press, drag, release) = (
                ev(GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_PRESS),
                ev(GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_DRAG),
                ev(GHOSTTY_SELECTION_GESTURE_EVENT_TYPE_RELEASE),
            );
            let mut vt = Vt {
                term,
                shared,
                rows_it,
                cells,
                keys,
                key_event,
                mouse,
                last_mouse_report: Vec::new(),
                mouse_event,
                cols,
                rows,
                theme: theme(),
                base_palette: colors.palette,
                gesture,
                press,
                drag,
                release,
                program_selection: None,
                note_marks: Default::default(),
                drawn: Default::default(),
                seen: HashMap::new(),
                agent: false,
                agent_input: None,
                agent_input_dirty: true,
                seen_with: (0, 0),
                ruled: Vec::new(),
                placements_cache: RefCell::new(None),
                win32: Default::default(),
            };
            vt.apply_theme();
            vt
        }
    }

    /// An agent runs here, so we can theme and pin its input.
    pub fn set_agent(&mut self, agent: bool) {
        if self.agent != agent {
            self.agent = agent;
            self.seen.clear();
            self.agent_input = None;
            self.agent_input_dirty = true;
        }
    }

    /// Switches colors live (settings.json changed).
    pub fn set_theme(&mut self, theme: Theme) {
        if self.theme != theme {
            self.theme = theme;
            self.apply_theme();
            // Rows carry the theme's own colors too (the selection's).
            self.seen.clear();
            self.agent_input_dirty = true;
        }
    }

    fn apply_theme(&mut self) {
        let c = |rgb: Rgb| GhosttyColorRgb { r: rgb.0, g: rgb.1, b: rgb.2 };
        let t = &self.theme;
        let (fg, bg, cur) = (c(t.fg), c(t.bg), c(t.cursor));
        let mut palette = self.base_palette;
        for (i, rgb) in t.palette16.iter().enumerate() {
            palette[i] = c(*rgb);
        }
        unsafe {
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_FOREGROUND, &fg as *const _ as *const c_void);
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_BACKGROUND, &bg as *const _ as *const c_void);
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_CURSOR, &cur as *const _ as *const c_void);
            ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_COLOR_PALETTE, &palette as *const _ as *const c_void);
        }
    }


    /// What the terminal wants to say back to the program since the last call.
    pub fn take_replies(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.shared.replies)
    }

    /// Visible kitty graphics placements, bottom layer first.
    pub fn placements(&self) -> Vec<Placement> {
        if let Some(placements) = self.placements_cache.borrow().as_ref() {
            return placements.clone();
        }
        let mut out = Vec::new();
        unsafe {
            let mut g: GhosttyKittyGraphics = std::ptr::null_mut();
            if ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_KITTY_GRAPHICS, &mut g as *mut _ as *mut c_void) != GHOSTTY_SUCCESS || g.is_null() {
                return out;
            }
            let mut it: GhosttyKittyGraphicsPlacementIterator = std::ptr::null_mut();
            if ghostty_kitty_graphics_placement_iterator_new(std::ptr::null(), &mut it) != GHOSTTY_SUCCESS {
                return out;
            }
            let mut specs = Vec::new();
            if ghostty_kitty_graphics_get(g, GHOSTTY_KITTY_GRAPHICS_DATA_PLACEMENT_ITERATOR, &mut it as *mut _ as *mut c_void) == GHOSTTY_SUCCESS {
                while ghostty_kitty_graphics_placement_next(it) {
                    let (mut id, mut z, mut virt) = (0u32, 0i32, false);
                    ghostty_kitty_graphics_placement_get(it, GHOSTTY_KITTY_GRAPHICS_PLACEMENT_DATA_IMAGE_ID, &mut id as *mut _ as *mut c_void);
                    ghostty_kitty_graphics_placement_get(it, GHOSTTY_KITTY_GRAPHICS_PLACEMENT_DATA_Z, &mut z as *mut _ as *mut c_void);
                    ghostty_kitty_graphics_placement_get(it, GHOSTTY_KITTY_GRAPHICS_PLACEMENT_DATA_IS_VIRTUAL, &mut virt as *mut _ as *mut c_void);
                    let img = ghostty_kitty_graphics_image(g, id);
                    if virt {
                        let (mut placement_id, mut columns, mut rows) = (0u32, 0u32, 0u32);
                        ghostty_kitty_graphics_placement_get(it, GHOSTTY_KITTY_GRAPHICS_PLACEMENT_DATA_PLACEMENT_ID, &mut placement_id as *mut _ as *mut c_void);
                        ghostty_kitty_graphics_placement_get(it, GHOSTTY_KITTY_GRAPHICS_PLACEMENT_DATA_COLUMNS, &mut columns as *mut _ as *mut c_void);
                        ghostty_kitty_graphics_placement_get(it, GHOSTTY_KITTY_GRAPHICS_PLACEMENT_DATA_ROWS, &mut rows as *mut _ as *mut c_void);
                        specs.push(KittyVirtualPlacementSpec { image_id: id, placement_id, columns, rows });
                        continue;
                    }
                    if img.is_null() {
                        continue;
                    }
                    let mut info = GhosttyKittyGraphicsPlacementRenderInfo { size: std::mem::size_of::<GhosttyKittyGraphicsPlacementRenderInfo>(), ..Default::default() };
                    if ghostty_kitty_graphics_placement_render_info(it, img, self.term, &mut info) != GHOSTTY_SUCCESS || !info.viewport_visible {
                        continue;
                    }
                    let mut generation = 0u64;
                    ghostty_kitty_graphics_image_get(img, GHOSTTY_KITTY_IMAGE_DATA_GENERATION, &mut generation as *mut _ as *mut c_void);
                    out.push(Placement {
                        image: id,
                        generation,
                        col: info.viewport_col,
                        row: info.viewport_row,
                        width: info.pixel_width,
                        height: info.pixel_height,
                        source: [info.source_x, info.source_y, info.source_width, info.source_height],
                        offset: [0, 0],
                        cell_pixels: None,
                        z,
                    });
                }
            }
            ghostty_kitty_graphics_placement_iterator_free(it);
            out.extend(self.kitty_virtual_image_placements(g, &specs));
        }
        out.sort_by_key(|p| p.z);
        *self.placements_cache.borrow_mut() = Some(out.clone());
        out
    }

    fn kitty_virtual_image_placements(&self, graphics: GhosttyKittyGraphics, specs: &[KittyVirtualPlacementSpec]) -> Vec<Placement> {
        if specs.is_empty() {
            return Vec::new();
        }
        let (mut width, mut height) = (0u32, 0u32);
        unsafe {
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_WIDTH_PX, &mut width as *mut _ as *mut c_void);
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_HEIGHT_PX, &mut height as *mut _ as *mut c_void);
        }
        let cell_width = (width / u32::from(self.cols.max(1))).max(1);
        let cell_height = (height / u32::from(self.rows.max(1))).max(1);
        let mut runs = Vec::new();
        for y in 0..self.rows {
            let Some(first) = self.grid_ref(GHOSTTY_POINT_TAG_VIEWPORT, 0, u32::from(y)) else { continue };
            let mut row = GhosttyRow::default();
            let mut placeholders = false;
            unsafe {
                ghostty_grid_ref_row(&first, &mut row);
                ghostty_row_get(row, GHOSTTY_ROW_DATA_KITTY_VIRTUAL_PLACEHOLDER, &mut placeholders as *mut _ as *mut c_void);
            }
            if !placeholders {
                continue;
            }
            let mut current: Option<KittyVirtualRun> = None;
            for x in 0..self.cols {
                let cell = self.grid_ref(GHOSTTY_POINT_TAG_VIEWPORT, x, u32::from(y))
                    .and_then(|grid_ref| kitty_virtual_cell(x, y, &grid_ref));
                match cell {
                    Some(cell) => {
                        if let Some(run) = current.as_mut() {
                            if run.append(cell) {
                                continue;
                            }
                            runs.push(*run);
                        }
                        current = Some(KittyVirtualRun::from_cell(cell));
                    }
                    None => {
                        if let Some(run) = current.take() {
                            runs.push(run);
                        }
                    }
                }
            }
            if let Some(run) = current {
                runs.push(run);
            }
        }
        let mut placements = Vec::new();
        for run in runs {
            let id = run.image_id();
            let Some(spec) = specs.iter().find(|spec| spec.image_id == id
                && (run.placement_id == 0 || spec.placement_id == run.placement_id)) else { continue };
            let image = unsafe { ghostty_kitty_graphics_image(graphics, id) };
            if image.is_null() {
                continue;
            }
            let (mut image_width, mut image_height, mut generation) = (0u32, 0u32, 0u64);
            unsafe {
                ghostty_kitty_graphics_image_get(image, GHOSTTY_KITTY_IMAGE_DATA_WIDTH, &mut image_width as *mut _ as *mut c_void);
                ghostty_kitty_graphics_image_get(image, GHOSTTY_KITTY_IMAGE_DATA_HEIGHT, &mut image_height as *mut _ as *mut c_void);
                ghostty_kitty_graphics_image_get(image, GHOSTTY_KITTY_IMAGE_DATA_GENERATION, &mut generation as *mut _ as *mut c_void);
            }
            if let Some(placement) = kitty_virtual_placement_geometry(run, *spec, image_width, image_height, cell_width, cell_height, generation) {
                placements.push(placement);
            }
        }
        placements
    }

    /// An image's pixels as BGRA (what GPUI uploads), cropped to `source`.
    pub fn image_bgra(&self, id: u32, source: [u32; 4]) -> Option<(u32, u32, Vec<u8>)> {
        unsafe {
            let mut g: GhosttyKittyGraphics = std::ptr::null_mut();
            ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_KITTY_GRAPHICS, &mut g as *mut _ as *mut c_void);
            let img = (!g.is_null()).then(|| ghostty_kitty_graphics_image(g, id)).filter(|i| !i.is_null())?;
            let (mut w, mut h, mut fmt) = (0u32, 0u32, GHOSTTY_KITTY_IMAGE_FORMAT_RGBA);
            let (mut ptr, mut len): (*const u8, usize) = (std::ptr::null(), 0);
            ghostty_kitty_graphics_image_get(img, GHOSTTY_KITTY_IMAGE_DATA_WIDTH, &mut w as *mut _ as *mut c_void);
            ghostty_kitty_graphics_image_get(img, GHOSTTY_KITTY_IMAGE_DATA_HEIGHT, &mut h as *mut _ as *mut c_void);
            ghostty_kitty_graphics_image_get(img, GHOSTTY_KITTY_IMAGE_DATA_FORMAT, &mut fmt as *mut _ as *mut c_void);
            if ghostty_kitty_graphics_image_get(img, GHOSTTY_KITTY_IMAGE_DATA_DATA_PTR, &mut ptr as *mut _ as *mut c_void) != GHOSTTY_SUCCESS || ptr.is_null() {
                return None;
            }
            ghostty_kitty_graphics_image_get(img, GHOSTTY_KITTY_IMAGE_DATA_DATA_LEN, &mut len as *mut _ as *mut c_void);
            let px = std::slice::from_raw_parts(ptr, len);
            let bpp = match fmt {
                GHOSTTY_KITTY_IMAGE_FORMAT_RGB => 3,
                GHOSTTY_KITTY_IMAGE_FORMAT_GRAY_ALPHA => 2,
                GHOSTTY_KITTY_IMAGE_FORMAT_GRAY => 1,
                _ => 4,
            };
            let [sx, sy, sw, sh] = source;
            let (sw, sh) = (sw.min(w.saturating_sub(sx)), sh.min(h.saturating_sub(sy)));
            if sw == 0 || sh == 0 {
                return None;
            }
            let mut out = Vec::with_capacity((sw * sh * 4) as usize);
            for y in sy..sy + sh {
                for x in sx..sx + sw {
                    let i = ((y * w + x) as usize) * bpp;
                    let p = px.get(i..i + bpp)?;
                    let (r, g, b, a) = match bpp {
                        4 => (p[0], p[1], p[2], p[3]),
                        3 => (p[0], p[1], p[2], 255),
                        2 => (p[0], p[0], p[0], p[1]),
                        _ => (p[0], p[0], p[0], 255),
                    };
                    out.extend_from_slice(&[b, g, r, a]);
                }
            }
            Some((sw, sh, out))
        }
    }

    /// Feeds one mouse step of a selection gesture (cell + pixel position in the grid).
    /// Applies the resulting selection; a plain click clears it.
    pub fn select(&mut self, step: Select, col: u16, row: u16, x: f32, y: f32, cell_w: f32, height: f32) {
        self.program_selection = None;
        let last_row = self.history_rows().saturating_sub(1);
        unsafe {
            let mut r = GhosttyGridRef { size: std::mem::size_of::<GhosttyGridRef>(), ..Default::default() };
            let mut p = GhosttyPoint { tag: GHOSTTY_POINT_TAG_VIEWPORT, ..Default::default() };
            p.value.coordinate = GhosttyPointCoordinate { x: col.min(self.cols.saturating_sub(1)), y: row.min(last_row) as u32 };
            if ghostty_terminal_grid_ref(self.term, p, &mut r) != GHOSTTY_SUCCESS {
                return;
            }
            // Ghostty takes the cell width as a whole number: at zoom a cell is
            // 9.75 px, and 9 put "the middle of a cell" in the wrong place, so
            // the highlight jumped between cells while dragging. Positions and
            // geometry go in 1/64 px, where the width stays exact.
            let pos = GhosttySurfacePosition { x: (x * SUBPIXEL) as f64, y: (y * SUBPIXEL) as f64 };
            let e = match step {
                Select::Press => self.press,
                Select::Drag => self.drag,
                Select::Release => self.release,
            };
            ghostty_selection_gesture_event_set(e, GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REF, &r as *const _ as *const c_void);
            ghostty_selection_gesture_event_set(e, GHOSTTY_SELECTION_GESTURE_EVENT_OPT_POSITION, &pos as *const _ as *const c_void);
            match step {
                Select::Press => {
                    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0);
                    ghostty_selection_gesture_event_set(e, GHOSTTY_SELECTION_GESTURE_EVENT_OPT_TIME_NS, &now as *const _ as *const c_void);
                    // GPUI doesn't expose the platform's double-click interval.
                    let interval = 500_000_000u64;
                    let distance = f64::from(4.0 * SUBPIXEL);
                    ghostty_selection_gesture_event_set(e, GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REPEAT_INTERVAL_NS, &interval as *const _ as *const c_void);
                    ghostty_selection_gesture_event_set(e, GHOSTTY_SELECTION_GESTURE_EVENT_OPT_REPEAT_DISTANCE, &distance as *const _ as *const c_void);
                }
                Select::Drag => {
                    let g = GhosttySelectionGestureGeometry {
                        columns: self.cols as u32,
                        cell_width: (cell_w.max(1.0) * SUBPIXEL).round() as u32,
                        padding_left: 0,
                        screen_height: (height.max(1.0) * SUBPIXEL).round() as u32,
                    };
                    ghostty_selection_gesture_event_set(e, GHOSTTY_SELECTION_GESTURE_EVENT_OPT_GEOMETRY, &g as *const _ as *const c_void);
                }
                Select::Release => {}
            }
            let mut sel = GhosttySelection { size: std::mem::size_of::<GhosttySelection>(), ..Default::default() };
            match ghostty_selection_gesture_event(self.gesture, self.term, e, &mut sel) {
                GHOSTTY_SUCCESS => {
                    ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, &sel as *const _ as *const c_void);
                }
                _ if matches!(step, Select::Press) => {
                    ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, std::ptr::null());
                }
                _ => {}
            }
        }
        if matches!(step, Select::Release) && (self.alt_screen() || self.mouse_tracking()) {
            self.program_selection = program_selection::Selection::capture(self);
        }
    }

    /// The selected text, if anything is selected.
    pub fn selection_text(&self) -> Option<String> {
        if let Some(saved) = &self.program_selection {
            return Some(saved.text.clone());
        }
        selection_text(self.term, None)
    }

    pub fn note_anchor(&mut self) -> Option<String> {
        self.note_marks.keep(self.term)
    }

    pub fn reveal_note(&mut self, anchor: Option<&str>, text: &str) -> bool {
        if !self.note_marks.reveal(self.term, anchor, text) {
            return false;
        }
        self.program_selection = None;
        self.placements_cache.get_mut().take();
        true
    }

    fn grid_ref(&self, tag: GhosttyPointTag, x: u16, y: u32) -> Option<GhosttyGridRef> {
        let mut r = GhosttyGridRef { size: std::mem::size_of::<GhosttyGridRef>(), ..Default::default() };
        let mut p = GhosttyPoint { tag, ..Default::default() };
        p.value.coordinate = GhosttyPointCoordinate { x, y };
        (unsafe { ghostty_terminal_grid_ref(self.term, p, &mut r) } == GHOSTTY_SUCCESS).then_some(r)
    }

    /// The link at a viewport cell: a link the program marked (OSC 8), or a
    /// URL or path in the text. Follows lines the terminal wrapped, also into
    /// rows scrolled out of view.
    pub fn link_at(&self, col: u16, row: u16, find: impl FnOnce(&str, usize) -> Option<std::ops::Range<usize>>) -> Option<LinkHit> {
        let history_rows = self.history_rows();
        if col >= self.cols || row >= history_rows {
            return None;
        }
        // Screen rows count from the top of the scrollback; the viewport starts at `top`.
        let top = unsafe {
            let r = self.grid_ref(GHOSTTY_POINT_TAG_VIEWPORT, 0, 0)?;
            let mut p = GhosttyPointCoordinate::default();
            if ghostty_terminal_point_from_grid_ref(self.term, &r, GHOSTTY_POINT_TAG_SCREEN, &mut p) != GHOSTTY_SUCCESS {
                return None;
            }
            p.y
        };
        let hovered = top + row as u32;
        let wraps = |y: u32| unsafe {
            let Some(r) = self.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 0, y) else { return false };
            let mut line: GhosttyRow = Default::default();
            let mut wrap = false;
            ghostty_grid_ref_row(&r, &mut line) == GHOSTTY_SUCCESS
                && ghostty_row_get(line, GHOSTTY_ROW_DATA_WRAP, &mut wrap as *mut _ as *mut c_void) == GHOSTTY_SUCCESS
                && wrap
        };
        // A URL longer than this many rows isn't one worth finding.
        const REACH: u32 = 32;
        let mut first = hovered;
        while first > 0 && hovered - first < REACH && wraps(first - 1) {
            first -= 1;
        }
        let mut last = hovered;
        while last - hovered < REACH && wraps(last) && self.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 0, last + 1).is_some() {
            last += 1;
        }

        struct Spot {
            y: u32,
            x: u16,
            width: u16,
            byte: usize,
            uri: Option<String>,
        }
        let mut text = String::new();
        let mut spots: Vec<Spot> = Vec::new();
        for y in first..=last {
            let mut r = self.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 0, y)?;
            for x in 0..self.cols {
                r.x = x;
                let (wide, linked) = unsafe {
                    let mut cell: GhosttyCell = Default::default();
                    ghostty_grid_ref_cell(&r, &mut cell);
                    let mut wide: GhosttyCellWide = GHOSTTY_CELL_WIDE_NARROW;
                    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_WIDE, &mut wide as *mut _ as *mut c_void);
                    let mut linked = false;
                    ghostty_cell_get(cell, GHOSTTY_CELL_DATA_HAS_HYPERLINK, &mut linked as *mut _ as *mut c_void);
                    (wide, linked)
                };
                if wide == GHOSTTY_CELL_WIDE_SPACER_TAIL || wide == GHOSTTY_CELL_WIDE_SPACER_HEAD {
                    continue;
                }
                let byte = text.len();
                let mut cps = [0u32; 16];
                let mut len = 0usize;
                unsafe { ghostty_grid_ref_graphemes(&r, cps.as_mut_ptr(), cps.len(), &mut len) };
                let before = text.len();
                text.extend(cps[..len.min(cps.len())].iter().filter_map(|c| char::from_u32(*c)));
                if text.len() == before {
                    text.push(' ');
                }
                let uri = linked.then(|| hyperlink_uri(&r)).flatten();
                let width = if wide == GHOSTTY_CELL_WIDE_WIDE { 2 } else { 1 };
                spots.push(Spot { y, x, width, byte, uri });
            }
        }
        let at = spots.iter().position(|s| s.y == hovered && s.x <= col && col < s.x + s.width)?;
        let (target, chosen): (String, Vec<&Spot>) = match spots[at].uri.clone() {
            Some(uri) => {
                let same = |s: &&Spot| s.uri.as_deref() == Some(uri.as_str());
                let start = spots[..at].iter().rposition(|s| !same(&s)).map_or(0, |i| i + 1);
                let end = spots[at..].iter().position(|s| !same(&s)).map_or(spots.len(), |i| at + i);
                (uri, spots[start..end].iter().collect())
            }
            None => {
                let range = find(&text, spots[at].byte)?;
                (text[range.clone()].to_owned(), spots.iter().filter(|s| range.contains(&s.byte)).collect())
            }
        };
        let mut spans = Spans::new();
        for s in chosen {
            let Some(vy) = s.y.checked_sub(top).filter(|vy| *vy < u32::from(history_rows)) else { continue };
            let end = s.x + s.width - 1;
            match spans.last_mut() {
                Some(last) if last.0 == vy as u16 => last.2 = end,
                _ => spans.push((vy as u16, s.x, end)),
            }
        }
        Some(LinkHit { target, spans })
    }

    pub fn clear_selection(&mut self) {
        self.program_selection = None;
        unsafe { ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, std::ptr::null()) };
    }

    pub fn write(&mut self, bytes: &[u8]) {
        self.placements_cache.get_mut().take();
        self.agent_input_dirty = true;
        self.win32.watch(bytes);
        unsafe { ghostty_terminal_vt_write(self.term, bytes.as_ptr(), bytes.len()) };
        if let Some(saved) = &mut self.program_selection {
            saved.dirty = true;
            let alternate = saved.alternate;
            if alternate != self.alt_screen() || (!alternate && !self.mouse_tracking()) {
                self.program_selection = None;
            }
        }
    }

    pub fn allow_clipboard_write(&mut self, allow: bool) {
        self.shared.clipboard_write = allow;
    }

    pub fn take_clipboard(&mut self) -> [Option<String>; 2] {
        std::mem::take(&mut self.shared.clipboard)
    }

    pub fn resize(&mut self, cols: u16, rows: u16, cell_w: u32, cell_h: u32) {
        if cols == 0 || rows == 0 {
            return;
        }
        self.placements_cache.get_mut().take();
        self.agent_input = None;
        self.agent_input_dirty = true;
        if (cols, rows) != (self.cols, self.rows) {
            self.program_selection = None;
        }
        self.cols = cols;
        self.rows = rows;
        unsafe { ghostty_terminal_resize(self.term, cols, rows, cell_w.max(1), cell_h.max(1)) };
    }

    pub fn take_title(&mut self) -> Option<String> {
        if !std::mem::take(&mut self.shared.title_changed) {
            return None;
        }
        let mut s = GhosttyString::default();
        unsafe { ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_TITLE, &mut s as *mut _ as *mut c_void) };
        if s.ptr.is_null() {
            return Some(String::new());
        }
        let bytes = unsafe { std::slice::from_raw_parts(s.ptr, s.len) };
        Some(String::from_utf8_lossy(bytes).into_owned())
    }

    pub fn kitty_keyboard_flags(&self) -> u8 {
        let mut flags = 0u8;
        unsafe { ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_KITTY_KEYBOARD_FLAGS, &mut flags as *mut _ as *mut c_void) };
        flags
    }

    fn get_bool(&self, data: GhosttyTerminalData) -> bool {
        let mut v = false;
        unsafe { ghostty_terminal_get(self.term, data, &mut v as *mut _ as *mut c_void) };
        v
    }

    fn mode(&self, mode: GhosttyMode) -> bool {
        let mut cfg = GhosttyTerminalModeConfig { mode, value: false };
        unsafe { ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_MODE, &mut cfg as *mut _ as *mut c_void) };
        cfg.value
    }

    pub fn mouse_tracking(&self) -> bool {
        self.get_bool(GHOSTTY_TERMINAL_DATA_MOUSE_TRACKING)
    }

    pub fn alt_screen(&self) -> bool {
        let mut screen: GhosttyTerminalScreen = GHOSTTY_TERMINAL_SCREEN_PRIMARY;
        unsafe { ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_ACTIVE_SCREEN, &mut screen as *mut _ as *mut c_void) };
        screen == GHOSTTY_TERMINAL_SCREEN_ALTERNATE
    }

    pub fn scroll_viewport(&mut self, delta: isize) {
        self.placements_cache.get_mut().take();
        let mut s = GhosttyTerminalScrollViewport { tag: GHOSTTY_SCROLL_VIEWPORT_DELTA, ..Default::default() };
        s.value.delta = delta;
        unsafe { ghostty_terminal_scroll_viewport(self.term, s) };
    }

    pub fn scroll_to_bottom(&mut self) {
        self.placements_cache.get_mut().take();
        let s = GhosttyTerminalScrollViewport { tag: GHOSTTY_SCROLL_VIEWPORT_BOTTOM, ..Default::default() };
        unsafe { ghostty_terminal_scroll_viewport(self.term, s) };
    }

    fn in_agent_history(&self) -> bool {
        self.agent && !self.get_bool(GHOSTTY_TERMINAL_DATA_VIEWPORT_ACTIVE) && !self.alt_screen()
    }

    /// The rows that are still backed by the scrollback viewport, above the pinned input.
    pub fn history_rows(&self) -> u16 {
        self.agent_input.as_ref().filter(|_| self.in_agent_history())
            .map_or(self.rows, |input| input.top as u16)
    }

    /// Keep reading history while editing a pinned draft. With no pinned draft,
    /// or when submitting it, input returns the viewport to the live screen.
    pub fn before_input(&mut self, follow_latest: bool) {
        if follow_latest || self.history_rows() == self.rows {
            self.scroll_to_bottom();
        }
    }

    fn capture_agent_input(&mut self) {
        let mut scrollbar = GhosttyTerminalScrollbar::default();
        let result = unsafe { ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_SCROLLBAR, (&mut scrollbar as *mut GhosttyTerminalScrollbar).cast()) };
        if result != GHOSTTY_SUCCESS {
            return;
        }
        // Read with the normal cell renderer, then restore the exact history position.
        // A scroll gesture can reuse this snapshot until the agent redraws its prompt.
        self.scroll_to_bottom();
        let live = self.viewport_frame();
        self.agent_input = AgentInput::from_live(live, self.ruled.first().map(|(_, row)| row));
        self.agent_input_dirty = false;
        let mut restore = GhosttyTerminalScrollViewport { tag: GHOSTTY_SCROLL_VIEWPORT_ROW, ..Default::default() };
        restore.value.row = scrollbar.offset as usize;
        unsafe { ghostty_terminal_scroll_viewport(self.term, restore) };
    }

    /// Wraps pasted text the way the program asked (bracketed paste or not).
    pub fn paste_bytes(&self, text: &str) -> Vec<u8> {
        if self.mode(BRACKETED_PASTE) {
            let clean = text.replace("\x1b[201~", "");
            [b"\x1b[200~".as_slice(), clean.as_bytes(), b"\x1b[201~"].concat()
        } else {
            text.replace("\r\n", "\r").replace('\n', "\r").into_bytes()
        }
    }

    /// Whether output since the last frame changed what's on screen: a title,
    /// or a cursor parked where it was, needs no frame.
    pub fn shows_change(&mut self) -> bool {
        if self.shared.held_since.is_some() || (self.agent_input_dirty && self.in_agent_history()) {
            return true;
        }
        unsafe {
            let state = self.shared.state;
            ghostty_render_state_update(state, self.term);
            let mut dirty: GhosttyRenderStateDirty = GHOSTTY_RENDER_STATE_DIRTY_FULL;
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_DIRTY, &mut dirty as *mut _ as *mut c_void);
            dirty != GHOSTTY_RENDER_STATE_DIRTY_FALSE || self.drawable() != self.drawn
        }
    }

    /// The cursor and the colors (from the updated render state), and the kitty
    /// images' generation.
    unsafe fn drawable(&self) -> (CursorKey, u64, u64) {
        unsafe {
            let mut cur = GhosttyRenderStateCursor { size: std::mem::size_of::<GhosttyRenderStateCursor>(), ..Default::default() };
            ghostty_render_state_get(self.shared.state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &mut cur as *mut _ as *mut c_void);
            let cursor = (cur.viewport_has_value, cur.viewport_x, cur.viewport_y, cur.visible, cur.visual_style as i32);
            let mut c = GhosttyRenderStateColors { size: std::mem::size_of::<GhosttyRenderStateColors>(), ..Default::default() };
            ghostty_render_state_get(self.shared.state, GHOSTTY_RENDER_STATE_DATA_COLORS, &mut c as *mut _ as *mut c_void);
            let mut h = std::hash::DefaultHasher::new();
            let rgb = |h: &mut std::hash::DefaultHasher, x: GhosttyColorRgb| std::hash::Hash::hash(&(x.r, x.g, x.b), h);
            for x in [c.background, c.foreground].into_iter().chain(c.palette).chain(c.cursor_has_value.then_some(c.cursor)) {
                rgb(&mut h, x);
            }
            let colors = std::hash::Hasher::finish(&h);
            let mut generation = 0u64;
            let mut g: GhosttyKittyGraphics = std::ptr::null_mut();
            if ghostty_terminal_get(self.term, GHOSTTY_TERMINAL_DATA_KITTY_GRAPHICS, &mut g as *mut _ as *mut c_void) == GHOSTTY_SUCCESS && !g.is_null() {
                ghostty_kitty_graphics_get(g, GHOSTTY_KITTY_GRAPHICS_DATA_GENERATION, &mut generation as *mut _ as *mut c_void);
            }
            (cursor, generation, colors)
        }
    }

    /// Updates the render state (respecting synchronized output) and reads one frame.
    pub fn frame(&mut self) -> Frame {
        if let Some(since) = self.shared.held_since
            && since.elapsed() > MAX_HOLD
        {
            let cfg = GhosttyTerminalModeConfig { mode: SYNC_OUTPUT, value: false };
            unsafe { ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_MODE, (&cfg as *const GhosttyTerminalModeConfig).cast()) };
            self.shared.held_since = None;
        }
        let in_history = self.in_agent_history();
        if in_history && self.agent_input_dirty && self.shared.held_since.is_none() {
            self.capture_agent_input();
        }
        let mut frame = self.viewport_frame();
        if self.shared.held_since.is_none()
            && let Some(saved) = &mut self.program_selection
            && std::mem::take(&mut saved.dirty)
            && let Some(change) = saved.relocate(&frame)
        {
            self.set_visible_selection(change);
            frame = self.viewport_frame();
        }
        if in_history && let Some(input) = &self.agent_input {
            input.pin(&mut frame);
        }
        frame
    }

    fn viewport_frame(&mut self) -> Frame {
        unsafe {
            let state = self.shared.state;
            if self.shared.held_since.is_none() {
                ghostty_render_state_update(state, self.term);
            }

            let mut colors = GhosttyRenderStateColors { size: std::mem::size_of::<GhosttyRenderStateColors>(), ..Default::default() };
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_COLORS, &mut colors as *mut _ as *mut c_void);
            let fg_default = Rgb::from(colors.foreground);
            let bg_default = Rgb::from(colors.background);

            // Rows libghostty keeps clean are taken as read last frame (see
            // "Row Identity" in its render.h); a resize or new colors (which
            // don't mark rows dirty) read them all.
            let drawable = self.drawable();
            let with = (self.cols, drawable.2);
            let mut dirty: GhosttyRenderStateDirty = GHOSTTY_RENDER_STATE_DIRTY_FULL;
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_DIRTY, &mut dirty as *mut _ as *mut c_void);
            let all = dirty == GHOSTTY_RENDER_STATE_DIRTY_FULL || with != self.seen_with;
            let mut seen = HashMap::with_capacity(self.rows as usize);
            let mut rows = Vec::with_capacity(self.rows as usize);
            let mut wraps = Vec::with_capacity(self.rows as usize);
            let mut selected_rows = Spans::new();
            let mut continued_prompt = false;
            let agent_bar = self.theme.agent_bar.filter(|_| self.agent);
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_ROW_ITERATOR, &mut self.rows_it as *mut _ as *mut c_void);
            while ghostty_render_state_row_iterator_next(self.rows_it) {
                let mut raw: GhosttyRow = Default::default();
                let mut wrap = false;
                let have_raw = ghostty_render_state_row_get(self.rows_it, GHOSTTY_RENDER_STATE_ROW_DATA_RAW, &mut raw as *mut _ as *mut c_void) == GHOSTTY_SUCCESS;
                if have_raw {
                    ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP, &mut wrap as *mut _ as *mut c_void);
                }
                wraps.push(wrap);
                let mut sel = GhosttyRenderStateRowSelection { size: std::mem::size_of::<GhosttyRenderStateRowSelection>(), ..Default::default() };
                let selected = ghostty_render_state_row_get(self.rows_it, GHOSTTY_RENDER_STATE_ROW_DATA_SELECTION, &mut sel as *mut _ as *mut c_void)
                    == GHOSTTY_SUCCESS;
                let selection = selected.then_some((sel.start_x, sel.end_x));
                if selected {
                    selected_rows.push((rows.len() as u16, sel.start_x, sel.end_x));
                }
                let mut id = GhosttyRenderStateRowId::default();
                let known = ghostty_render_state_row_get(self.rows_it, GHOSTTY_RENDER_STATE_ROW_DATA_ID, &mut id as *mut _ as *mut c_void) == GHOSTTY_SUCCESS;
                // Everything changed: no row is kept (but each is remembered).
                let mut row_dirty = true;
                if !all {
                    ghostty_render_state_row_get(self.rows_it, GHOSTTY_RENDER_STATE_ROW_DATA_DIRTY, &mut row_dirty as *mut _ as *mut c_void);
                }
                let previous = known.then(|| self.seen.get(&id.bits)).flatten();
                if have_raw && rows.is_empty() && previous.is_some_and(|row| row.continued_prompt) {
                    let mut continuation = false;
                    if ghostty_row_get(raw, GHOSTTY_ROW_DATA_WRAP_CONTINUATION, &mut continuation as *mut _ as *mut c_void) == GHOSTTY_SUCCESS {
                        continued_prompt = continuation;
                    }
                }
                let same = previous.filter(|row| !row_dirty && row.selection == selection && row.continued_prompt == continued_prompt);
                let row = match same {
                    Some(row) => row.clone(),
                    None => {
                        ghostty_render_state_row_get(self.rows_it, GHOSTTY_RENDER_STATE_ROW_DATA_CELLS, &mut self.cells as *mut _ as *mut c_void);
                        let mut row = Vec::with_capacity(self.cols as usize);
                        let mut x: u16 = 0;
                        while ghostty_render_state_row_cells_next(self.cells) {
                            row.push(self.read_cell(fg_default, selected && x >= sel.start_x && x <= sel.end_x));
                            x += 1;
                        }
                        let prompt_color = agent_bar.filter(|_| continued_prompt || plain_agent_prompt(&row, bg_default, selection));
                        if let Some(color) = prompt_color {
                            for c in &mut row {
                                if c.bg.is_none() || (c.bg == Some(bg_default) && c.bg != Some(self.theme.selection_bg)) {
                                    c.bg = Some(color);
                                    c.fg = agent_bar_ink(c.fg, self.theme.fg);
                                    c.bar = true;
                                }
                            }
                        }
                        CachedRow { cells: Rc::new(row), selection, continued_prompt, plain_prompt: prompt_color.is_some() }
                    }
                };
                continued_prompt = row.plain_prompt && wrap;
                rows.push(row.cells.clone());
                if known {
                    seen.insert(id.bits, row);
                }
            }
            (self.seen, self.seen_with) = (seen, with);
            let mut cur = GhosttyRenderStateCursor { size: std::mem::size_of::<GhosttyRenderStateCursor>(), ..Default::default() };
            ghostty_render_state_get(state, GHOSTTY_RENDER_STATE_DATA_CURSOR, &mut cur as *mut _ as *mut c_void);
            self.ruled = match agent_bar {
                Some(color) => bar_between_rules(&mut rows, color, self.theme.fg, cur.viewport_has_value.then_some(usize::from(cur.viewport_y)), &self.ruled),
                None => Vec::new(),
            };
            let cursor = (cur.visible && cur.viewport_has_value).then(|| Cursor {
                x: if cur.wide_tail { cur.viewport_x.saturating_sub(1) } else { cur.viewport_x },
                y: cur.viewport_y,
                shape: match cur.visual_style {
                    GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BAR => CursorShape::Bar,
                    GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_UNDERLINE => CursorShape::Underline,
                    GHOSTTY_RENDER_STATE_CURSOR_VISUAL_STYLE_BLOCK_HOLLOW => CursorShape::Hollow,
                    _ => CursorShape::Block,
                },
                color: if colors.cursor_has_value { colors.cursor.into() } else { fg_default },
            });

            self.drawn = drawable;
            ghostty_render_state_clean(state);
            let cursor_cell = cur.viewport_has_value.then_some((cur.viewport_x, cur.viewport_y));
            Frame { rows, wraps, selection: selected_rows, all, cursor, cursor_cell, bg: bg_default }
        }
    }

    unsafe fn read_cell(&mut self, fg_default: Rgb, selected: bool) -> Cell {
        unsafe {
            let c = self.cells;
            let mut raw: GhosttyCell = Default::default();
            ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_RAW, &mut raw as *mut _ as *mut c_void);
            let mut wide: GhosttyCellWide = GHOSTTY_CELL_WIDE_NARROW;
            ghostty_cell_get(raw, GHOSTTY_CELL_DATA_WIDE, &mut wide as *mut _ as *mut c_void);

            let mut style = GhosttyStyle { size: std::mem::size_of::<GhosttyStyle>(), ..Default::default() };
            ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_STYLE, &mut style as *mut _ as *mut c_void);

            let mut fg = GhosttyColorRgb::default();
            let fg = if ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_FG_COLOR, &mut fg as *mut _ as *mut c_void)
                == GHOSTTY_SUCCESS
            {
                Rgb::from(fg)
            } else {
                fg_default
            };
            let mut bg = GhosttyColorRgb::default();
            let bg = (ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_BG_COLOR, &mut bg as *mut _ as *mut c_void)
                == GHOSTTY_SUCCESS)
                .then(|| Rgb::from(bg));

            let (mut fg, mut bg) = (fg, bg);
            let mut bar = false;
            if self.agent && !style.inverse && bg.is_some_and(|c| is_agent_bar(c, self.theme.bg)) && self.theme.agent_bar.is_some() {
                bg = self.theme.agent_bar;
                fg = agent_bar_ink(fg, self.theme.fg);
                bar = true;
            }
            if style.inverse {
                let new_fg = bg.unwrap_or(self.theme.bg);
                bg = Some(fg);
                fg = new_fg;
            }
            if selected {
                bg = Some(self.theme.selection_bg);
                bar = false;
            }
            let mut text = CellText::default();
            if wide != GHOSTTY_CELL_WIDE_SPACER_TAIL && wide != GHOSTTY_CELL_WIDE_SPACER_HEAD && !style.invisible {
                let mut len: u32 = 0;
                ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_LEN, &mut len as *mut _ as *mut c_void);
                if len > 0 {
                    let len = len as usize;
                    if len <= 8 {
                        let mut cps = [0u32; 8];
                        ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_BUF, cps.as_mut_ptr() as *mut c_void);
                        text = CellText::from_codepoints(&cps[..len]);
                    } else {
                        let mut cps = vec![0u32; len];
                        ghostty_render_state_row_cells_get(c, GHOSTTY_RENDER_STATE_ROW_CELLS_DATA_GRAPHEMES_BUF, cps.as_mut_ptr() as *mut c_void);
                        text = CellText::from_codepoints(&cps);
                    }
                }
            }

            if text.starts_with('\u{10eeee}') {
                text.clear();
                style.underline = 0;
                style.strikethrough = false;
            }

            // Contrast adjustment is opt-in; graphics always keep their colors.
            if self.theme.minimum_contrast > 1.0 && !preserves_graphics_color(&text) {
                fg = readable(fg, bg.unwrap_or(self.theme.bg), self.theme.minimum_contrast);
            }

            Cell {
                text,
                fg,
                bg,
                bar,
                bold: style.bold,
                italic: style.italic,
                faint: style.faint,
                underline: style.underline != 0,
                strike: style.strikethrough,
                wide: wide == GHOSTTY_CELL_WIDE_WIDE,
            }
        }
    }

    /// Encodes one key press with the program's current keyboard modes.
    /// `consumed`: the modifiers that went into making `text` (Shift for ":",
    /// Option for "\u{df}" on a Mac), as Ghostty reports them. Without it the
    /// kitty keyboard protocol reports shift+; and Neovim never sees ":".
    pub fn encode_key(&mut self, key: GhosttyKey, mods: GhosttyMods, consumed: GhosttyMods, text: Option<&str>, unshifted: Option<char>) -> Vec<u8> {
        unsafe {
            ghostty_key_encoder_setopt_from_terminal(self.keys, self.term);
            #[cfg(target_os = "macos")]
            {
                let option = if gpui_macos::option_as_alt() { GHOSTTY_OPTION_AS_ALT_TRUE } else { GHOSTTY_OPTION_AS_ALT_FALSE };
                ghostty_key_encoder_setopt(self.keys, GHOSTTY_KEY_ENCODER_OPT_MACOS_OPTION_AS_ALT, &option as *const _ as *const c_void);
            }
            let e = self.key_event;
            ghostty_key_event_set_action(e, GHOSTTY_KEY_ACTION_PRESS);
            ghostty_key_event_set_key(e, key);
            ghostty_key_event_set_mods(e, mods);
            let printable = text.is_some_and(|t| !t.is_empty() && !t.chars().any(|c| c.is_control()));
            ghostty_key_event_set_consumed_mods(e, if printable { consumed } else { 0 });
            match text {
                Some(t) if printable => {
                    ghostty_key_event_set_utf8(e, t.as_ptr() as *const _, t.len())
                }
                _ => ghostty_key_event_set_utf8(e, std::ptr::null(), 0),
            }
            ghostty_key_event_set_unshifted_codepoint(e, unshifted.map_or(0, |c| c as u32));
            let mut buf = [0u8; 128];
            let mut len = 0usize;
            let r = ghostty_key_encoder_encode(self.keys, e, buf.as_mut_ptr() as *mut _, buf.len(), &mut len);
            if r != GHOSTTY_SUCCESS {
                return Vec::new();
            }
            buf[..len].to_vec()
        }
    }

    /// Encodes a mouse event for a program that tracks the mouse. Positions are in pixels.
    #[allow(clippy::too_many_arguments)]
    pub fn encode_mouse(
        &mut self,
        action: GhosttyMouseAction,
        button: Option<GhosttyMouseButton>,
        mods: GhosttyMods,
        x: f32,
        y: f32,
        // (columns, rows, cell width, cell height), cells in px.
        size: (u32, u32, f32, f32),
        any_pressed: bool,
    ) -> Vec<u8> {
        // Ghostty takes whole-pixel cells; at zoom a cell is 11.7 px, and
        // rounding it alone made the reported column run ahead of the pointer
        // (2 cells by mid-line). So the position moves into a grid of whole
        // cells: same column and row exactly, pixels (SGR-pixels mode) within
        // a few percent.
        let (cols, rows, cw, ch) = size;
        let (cwi, chi) = (cw.round().max(1.0), ch.round().max(1.0));
        let (x, y) = (x / cw.max(1.0) * cwi, y / ch.max(1.0) * chi);
        unsafe {
            ghostty_mouse_encoder_setopt_from_terminal(self.mouse, self.term);
            let s = GhosttyMouseEncoderSize {
                size: std::mem::size_of::<GhosttyMouseEncoderSize>(),
                screen_width: cols * cwi as u32,
                screen_height: rows * chi as u32,
                cell_width: cwi as u32,
                cell_height: chi as u32,
                ..Default::default()
            };
            ghostty_mouse_encoder_setopt(self.mouse, GHOSTTY_MOUSE_ENCODER_OPT_SIZE, &s as *const _ as *const c_void);
            ghostty_mouse_encoder_setopt(self.mouse, GHOSTTY_MOUSE_ENCODER_OPT_ANY_BUTTON_PRESSED, &any_pressed as *const _ as *const c_void);
            let e = self.mouse_event;
            ghostty_mouse_event_set_action(e, action);
            match button {
                Some(b) => ghostty_mouse_event_set_button(e, b),
                None => ghostty_mouse_event_clear_button(e),
            }
            ghostty_mouse_event_set_mods(e, mods);
            ghostty_mouse_event_set_position(e, GhosttyMousePosition { x, y });
            let mut buf = [0u8; 64];
            let mut len = 0usize;
            let r = ghostty_mouse_encoder_encode(self.mouse, e, buf.as_mut_ptr() as *mut _, buf.len(), &mut len);
            if r != GHOSTTY_SUCCESS || len == 0 {
                return Vec::new();
            }
            // Refreshing the encoder's terminal/size options resets its cell tracking.
            if action == GHOSTTY_MOUSE_ACTION_MOTION && self.last_mouse_report == buf[..len] {
                return Vec::new();
            }
            self.last_mouse_report.clear();
            self.last_mouse_report.extend_from_slice(&buf[..len]);
            buf[..len].to_vec()
        }
    }
}

fn selection_text(term: GhosttyTerminal, saved: Option<&GhosttySelection>) -> Option<String> {
    unsafe {
        let opts = GhosttyTerminalSelectionFormatOptions {
            size: std::mem::size_of::<GhosttyTerminalSelectionFormatOptions>(),
            emit: GHOSTTY_FORMATTER_FORMAT_PLAIN,
            unwrap: true,
            trim: true,
            selection: saved.map_or(std::ptr::null(), |range| range),
        };
        let mut ptr: *mut u8 = std::ptr::null_mut();
        let mut len = 0usize;
        if ghostty_terminal_selection_format_alloc(term, std::ptr::null(), opts, &mut ptr, &mut len) != GHOSTTY_SUCCESS {
            return None;
        }
        if ptr.is_null() {
            return None;
        }
        let text = String::from_utf8_lossy(std::slice::from_raw_parts(ptr, len)).into_owned();
        ghostty_free(std::ptr::null(), ptr, len);
        (!text.is_empty()).then_some(text)
    }
}

impl Drop for Vt {
    fn drop(&mut self) {
        unsafe {
            ghostty_selection_gesture_event_free(self.press);
            ghostty_selection_gesture_event_free(self.drag);
            ghostty_selection_gesture_event_free(self.release);
            ghostty_selection_gesture_free(self.gesture, self.term);
            ghostty_mouse_event_free(self.mouse_event);
            ghostty_mouse_encoder_free(self.mouse);
            ghostty_key_event_free(self.key_event);
            ghostty_key_encoder_free(self.keys);
            ghostty_render_state_row_cells_free(self.cells);
            ghostty_render_state_row_iterator_free(self.rows_it);
            ghostty_terminal_free(self.term);
            ghostty_render_state_free(self.shared.state);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::links::PathStyle;

    fn find(text: &str, at: usize) -> Option<std::ops::Range<usize>> {
        crate::links::find(PathStyle::Posix, text, at)
    }

    #[test]
    fn scrollback_retains_five_thousand_styled_lines() {
        for cols in [80, 200] {
            let mut vt = Vt::new(cols, 25);
            for line in 1..=5000 {
                vt.write(format!("\x1b[1;31m{line:04}\x1b[0m {}\r\n", "x".repeat(cols as usize - 6)).as_bytes());
            }
            vt.scroll_viewport(-10_000);
            for first in (1..=5000).step_by(25) {
                let frame = vt.frame();
                for (offset, row) in frame.rows.iter().enumerate() {
                    let text: String = row.iter().map(|c| c.text.as_str()).collect();
                    assert!(text.starts_with(&format!("{:04} ", first + offset)), "{cols} columns: {text:?}");
                }
                vt.scroll_viewport(25);
            }
        }
    }

    #[test]
    fn styled_text_reaches_the_frame() {
        let mut vt = Vt::new(20, 3);
        vt.write(b"hi \x1b[1;31mred\x1b[0m\r\n\xe4\xb8\xad!");
        let f = vt.frame();
        assert_eq!(f.rows.len(), 3);
        let first: String = f.rows[0].iter().map(|c| c.text.as_str()).collect();
        assert!(first.starts_with("hi red"), "{first:?}");
        assert!(f.rows[0][3].bold);
        assert_eq!(f.rows[0][3].fg, theme().palette16[1]);
        assert!(f.rows[1][0].wide);
        assert_eq!(f.rows[1][0].text, "中");
        assert_eq!(f.rows[1][1].text, "");
        assert_eq!(f.rows[1][2].text, "!");
        let c = f.cursor.unwrap();
        assert_eq!((c.x, c.y), (3, 1));
    }

    #[test]
    fn a_frame_reads_again_only_the_rows_that_changed() {
        let mut vt = Vt::new(20, 4);
        // The cursor ends on the last row: the row it leaves counts as changed.
        vt.write(b"one\r\ntwo\r\nthree\r\n");
        let before = vt.frame();
        vt.write(b"\x1b[2;1Hchanged");
        let after = vt.frame();
        let same = |y: usize| Rc::ptr_eq(&before.rows[y], &after.rows[y]);
        assert!(same(0) && same(2), "untouched rows aren't read again");
        assert!(!same(1));
        assert!(after.rows[1].iter().map(|c| c.text.as_str()).collect::<String>().starts_with("changed"));
        vt.write(b"\x1b]4;1;rgb:12/34/56\x1b\\");
        let recolored = vt.frame();
        assert!(!Rc::ptr_eq(&after.rows[0], &recolored.rows[0]), "a palette change reads every row");
    }

    #[test]
    fn resize_queues_a_report_only_when_the_program_requested_it() {
        let mut vt = Vt::new(20, 4);
        vt.resize(30, 5, 9, 18);
        assert!(vt.take_replies().is_empty(), "a shell receives no resize input");
        vt.write(b"\x1b[?2048h");
        vt.take_replies();
        vt.resize(40, 6, 9, 18);
        assert_eq!(vt.take_replies(), b"\x1b[48;6;40;108;360t");
        assert!(vt.take_replies().is_empty(), "the report is sent only once");
        vt.write(b"\x1b[?2048l");
        vt.resize(50, 7, 9, 18);
        assert!(vt.take_replies().is_empty());
    }

    #[test]
    fn text_that_would_vanish_turns_readable() {
        let (ink, white, dark_red) = (Rgb(0x25, 0x27, 0x2c), Rgb(0xff, 0xff, 0xff), Rgb(0x46, 0x1e, 0x20));
        assert_eq!(readable(ink, white, 1.6), ink);
        assert_ne!(readable(ink, dark_red, 1.6), ink);
        assert_eq!(readable(Rgb(0xfa, 0xfa, 0xfa), white, 1.6), Rgb(0x1b, 0x1b, 0x1e));
        // Dim text keeps its color.
        assert_eq!(readable(Rgb(0x7b, 0x7e, 0x87), white, 1.6), Rgb(0x7b, 0x7e, 0x87));
    }

    #[test]
    fn program_colors_are_unchanged_by_default_and_contrast_reloads_live() {
        let mut vt = Vt::new(8, 4);
        let original = theme();
        assert_eq!(original.minimum_contrast, 1.0);
        vt.write(b"\x1b[38;2;215;153;33;48;2;104;157;106m XX  \x1b[0m\r\n\x1b[38;5;178;48;5;72m XX  \x1b[0m\r\n\x1b[33;46m XX  \x1b[0m");
        let expected = [Rgb(215, 153, 33), Rgb(215, 175, 0), original.palette16[3]];
        let before = vt.frame();
        for (row, fg) in before.rows.iter().zip(expected) {
            assert_eq!(row[1].fg, fg);
        }
        vt.set_theme(Theme { minimum_contrast: 1.6, ..original.clone() });
        let adjusted = vt.frame();
        for (i, fg) in expected.iter().enumerate() {
            assert_ne!(adjusted.rows[i][1].fg, *fg);
            assert!(!Rc::ptr_eq(&before.rows[i], &adjusted.rows[i]));
        }
        vt.set_theme(original);
        let restored = vt.frame();
        for (i, fg) in expected.iter().enumerate() {
            assert_eq!(restored.rows[i][1].fg, *fg);
        }
    }

    #[test]
    fn graphics_keep_low_contrast_colors_in_frames() {
        let mut vt = Vt::new(8, 2);
        vt.set_theme(Theme { minimum_contrast: 1.6, ..theme() });
        let fg = Rgb(30, 31, 40);
        for code in (0x2500..=0x259f).chain(0xe0b0..=0xe0d7).chain(0x1fb00..=0x1fbff).chain(0x1cc00..=0x1cebf).chain([0x23fa]) {
            let ch = char::from_u32(code).unwrap();
            vt.write(format!("\x1b[H\x1b[38;2;30;31;40;48;2;32;33;42m{ch}X").as_bytes());
            let frame = vt.frame();
            assert_eq!(frame.rows[0][0].fg, fg, "{code:x}");
            let text = frame.rows[0].iter().find(|c| c.text == "X").unwrap();
            assert_ne!(text.fg, fg, "ordinary text still gets contrast adjustment");
        }
        for code in [0x24ff, 0x25a0, 0xe0af, 0xe0d8, 0x1faff, 0x1fc00, 0x1cbff, 0x1cec0] {
            assert!(!preserves_graphics_color(&char::from_u32(code).unwrap().to_string()), "{code:x}");
        }
    }

    #[test]
    fn repeated_clicks_select_words_then_lines() {
        let mut vt = Vt::new(30, 3);
        vt.write(b"hello world\r\nsecond line");
        for (x, expected) in [(12.0, None), (14.0, Some("hello")), (13.0, Some("hello world"))] {
            vt.select(Select::Press, 1, 0, x, 5.0, 10.0, 60.0);
            vt.select(Select::Release, 1, 0, x, 5.0, 10.0, 60.0);
            assert_eq!(vt.selection_text().as_deref(), expected);
        }
        // A nearby cell outside the pixel tolerance starts a new gesture.
        vt.select(Select::Press, 2, 0, 27.0, 5.0, 10.0, 60.0);
        vt.select(Select::Release, 2, 0, 27.0, 5.0, 10.0, 60.0);
        assert_eq!(vt.selection_text(), None);
    }

    #[test]
    fn keys_follow_the_program_modes() {
        let mut vt = Vt::new(20, 3);
        assert_eq!(vt.encode_key(GHOSTTY_KEY_A, 0, 0, Some("a"), Some('a')), b"a");
        assert_eq!(vt.encode_key(GHOSTTY_KEY_C, GHOSTTY_MODS_CTRL as u16, 0, None, Some('c')), b"\x03");
        assert_eq!(vt.encode_key(GHOSTTY_KEY_ARROW_UP, 0, 0, None, None), b"\x1b[A");
        vt.write(b"\x1b[?1h"); // application cursor keys
        assert_eq!(vt.encode_key(GHOSTTY_KEY_ARROW_UP, 0, 0, None, None), b"\x1bOA");
    }

    #[test]
    fn an_agents_gray_bars_take_the_themes_color() {
        let bar_of = |agent: bool, sgr: &[u8]| {
            let mut vt = Vt::new(20, 2);
            vt.set_agent(agent);
            vt.write(sgr);
            vt.write(b"hi\x1b[0m");
            vt.frame().rows[0][0].bg
        };
        let soft = theme().agent_bar;
        assert!(soft.is_some());
        for gray in [b"\x1b[48;2;50;50;50m" as &[u8], b"\x1b[48;2;59;59;59m", b"\x1b[48;2;55;55;55m", b"\x1b[48;2;65;60;65m"] {
            assert_eq!(bar_of(true, gray), soft, "an agent's bar");
            assert_ne!(bar_of(false, gray), soft, "anything else keeps its own");
        }
        assert_eq!(bar_of(true, b"\x1b[48;2;34;80;40m"), Some(Rgb(34, 80, 40)), "a diff's color stays");
        assert_eq!(bar_of(true, b"\x1b[48;2;255;255;255m"), Some(Rgb(255, 255, 255)), "far from a bar");
        assert_ne!(bar_of(true, b"\x1b[7m"), soft, "a block cursor stays");

        let light = Rgb(0xf1, 0xf0, 0xec);
        assert!(is_agent_bar(Rgb(0xd9, 0xd8, 0xd4), light), "a bar worked out for the light theme");
        assert!(is_agent_bar(Rgb(0x2b, 0x2b, 0x2b), light), "one worked out for a black terminal");
        assert!(is_agent_bar(Rgb(0x41, 0x45, 0x4c), light), "Codex's input, worked out for a bluish black terminal");
        assert!(is_agent_bar(Rgb(0x4a, 0x4d, 0x54), light), "and its submitted message");
        assert!(!is_agent_bar(Rgb(0x6a, 0x6a, 0x6a), light), "a mid gray is the program's own");
        assert!(!is_agent_bar(Rgb(236, 236, 236), light), "an unrelated pale fill stays unchanged");
        assert!(!is_agent_bar(Rgb(0x90, 0x90, 0x90), light), "a gray far from both");
    }

    #[test]
    fn agent_input_follows_the_theme_even_with_an_explicit_foreground() {
        let mut vt = Vt::new(20, 5);
        vt.set_agent(true);
        let rule = "─".repeat(20);
        vt.write(format!("\x1b[48;2;43;43;43;38;2;255;255;255mpast\x1b[0m\r\n{rule}\r\n> \x1b[38;2;255;255;255mnow\x1b[0m\r\n{rule}").as_bytes());
        for (fg, bg, card) in [
            (Rgb(26, 26, 26), Rgb(241, 240, 236), Rgb(244, 243, 240)),
            (Rgb(237, 237, 237), Rgb(15, 15, 15), Rgb(34, 34, 34)),
        ] {
            vt.set_theme(Theme { fg, bg, agent_bar: Some(card), ..theme() });
            let frame = vt.frame();
            for cell in [&frame.rows[0][0], &frame.rows[2][2]] {
                assert!(cell.bar);
                assert_eq!(cell.bg, Some(card));
                assert_eq!(cell.fg, fg);
            }
        }
    }

    #[test]
    fn unpainted_submitted_prompts_keep_their_bar_through_a_soft_wrap() {
        let mut vt = Vt::new(16, 8);
        vt.write("❯ a submitted message\r\nreply\r\n> quote\r\n\x1b[34m❯ choice\x1b[0m\r\n› current".as_bytes());
        assert!(vt.frame().rows.iter().all(|row| row.iter().all(|c| !c.bar)));
        vt.set_agent(true);
        for (fg, bg, card) in [
            (Rgb(26, 26, 26), Rgb(255, 255, 255), Rgb(244, 243, 240)),
            (Rgb(237, 237, 237), Rgb(24, 24, 24), Rgb(34, 34, 34)),
        ] {
            vt.set_theme(Theme { fg, bg, agent_bar: Some(card), ..theme() });
            let frame = vt.frame();
            for y in [0, 1, 5] {
                assert!(frame.rows[y].iter().all(|c| c.bar && c.bg == Some(card)), "prompt row {y}");
            }
            for y in [2, 3, 4] {
                assert!(frame.rows[y].iter().all(|c| !c.bar), "ordinary output or picker row {y}");
            }
            assert_eq!(frame.rows[0][2].fg, fg);
            assert!(Rc::ptr_eq(&frame.rows[1], &vt.frame().rows[1]));
        }
        vt.write(b"\x1b[1;1Hx");
        let frame = vt.frame();
        assert!(frame.rows[..2].iter().all(|row| row.iter().all(|c| !c.bar)), "a redrawn prefix invalidates the wrapped row too");
    }

    #[test]
    fn codex_light_terminal_tints_use_the_rounded_bar_for_history_and_input() {
        let card = theme().agent_bar.unwrap();
        for (light, history) in [(Rgb(241, 240, 236), "236;235;231"), (Rgb(255, 255, 255), "249;249;249"), (Rgb(255, 255, 255), "245;245;245")] {
            let mut vt = Vt::new(24, 6);
            vt.set_agent(true);
            vt.set_theme(Theme { bg: light, ..theme() });
            vt.write(format!("\x1b[48;2;{history}m› message\x1b[K\x1b[0m\r\nanswer\r\n\x1b[48;5;255m› input\x1b[K\x1b[0m").as_bytes());
            for bg in [light, Rgb(15, 15, 15)] {
                vt.set_theme(Theme { bg, ..theme() });
                let frame = vt.frame();
                for y in [0, 2] {
                    assert!(frame.rows[y].iter().all(|c| c.bar && c.bg == Some(card)), "row {y}, history tint {history}, terminal {bg:?}");
                }
                assert!(frame.rows[1].iter().all(|c| !c.bar));
            }
        }
    }

    #[test]
    fn agent_scrollback_moves_history_without_moving_the_live_input() {
        let rule = "─".repeat(24);
        let formats = [
            format!("{rule}\r\n> draft\r\n{rule}\r\nstatus\x1b[6;8H\x1b[?25l"),
            "\x1b[48;2;43;43;43m› draft\x1b[0m\r\nstatus\x1b[7;8H".to_owned(),
            "❯ draft\r\nstatus\x1b[7;8H".to_owned(),
        ];
        let text = |frame: &Frame, y: usize| -> String {
            frame.rows[y].iter().map(|c| c.text.as_str()).collect()
        };
        for input in formats {
            let mut vt = Vt::new(24, 8);
            vt.set_agent(true);
            for line in 0..20 {
                vt.write(format!("history {line}\r\n").as_bytes());
            }
            vt.write(input.as_bytes());
            let live = vt.frame();
            let (_, y) = live.cursor_cell.unwrap();
            let y = usize::from(y);
            assert!(text(&live, y).contains("draft"));

            vt.scroll_viewport(-6);
            let history = vt.frame();
            assert!(text(&history, 0).starts_with("history"));
            assert_ne!(text(&history, 0), text(&live, 0));
            assert_eq!(text(&history, y), text(&live, y), "live input stays in place");
            assert_eq!(history.cursor_cell, live.cursor_cell);

            vt.before_input(false);
            vt.write(b" edited");
            assert!(vt.shows_change());
            let edited = vt.frame();
            assert_eq!(text(&history, 0), text(&edited, 0), "editing doesn't move history");
            assert!(text(&edited, y).contains("draft edited"), "the pinned input is still live");

            vt.scroll_viewport(-2);
            let older = vt.frame();
            assert_ne!(text(&older, 0), text(&edited, 0));
            assert_eq!(text(&older, y), text(&edited, y));

            vt.before_input(true);
            let latest = vt.frame();
            assert_eq!(text(&latest, 0), text(&live, 0));
            assert_eq!(text(&latest, y), text(&edited, y));
        }
    }

    #[test]
    fn a_ruled_prompt_with_a_software_cursor_stays_visible() {
        let mut vt = Vt::new(24, 8);
        vt.set_agent(true);
        for _ in 0..20 {
            vt.write(b"previous output\r\n");
        }
        let rule = "─".repeat(24);
        vt.write(format!("{rule}\r\n> draft\x1b[7m \x1b[0m\r\n{rule}\r\nstatus\x1b[1;1H\x1b[?25l").as_bytes());
        vt.scroll_viewport(-6);
        let frame = vt.frame();
        let text: String = frame.rows[5].iter().map(|cell| cell.text.as_str()).collect();
        assert!(text.contains("> draft"), "the software cursor's input stays visible");
    }

    #[test]
    fn antigravity_input_above_a_command_status_gets_the_rounded_bar() {
        let mut vt = Vt::new(28, 8);
        vt.set_agent(true);
        let rule = "─".repeat(28);
        vt.write(format!("Running command...\r\n{rule}\r\n> edit\r\n  more text\r\n{rule}\r\ncommand status\r\n{rule}\x1b[3;5H").as_bytes());
        let frame = vt.frame();
        assert!(frame.rows[2].iter().all(|cell| cell.bar));
        assert!(frame.rows[3].iter().all(|cell| cell.bar));
        assert!(frame.rows[5].iter().all(|cell| !cell.bar));
        assert_eq!(frame.rows[6][0].text, "─");
    }

    #[test]
    fn an_agents_input_between_two_rules_is_drawn_as_its_bar() {
        let rule = "─".repeat(20);
        let text = |row: &[Cell]| row.iter().map(|c| c.text.as_str()).collect::<String>().trim_end().to_owned();
        let open = |agent: bool, screen: &str| {
            let mut vt = Vt::new(20, 6);
            vt.set_agent(agent);
            vt.write(screen.as_bytes());
            vt
        };
        let soft = theme().agent_bar;
        let input = format!("hello\r\n\x1b[90m{rule}\x1b[0m\r\n> hi\r\n\x1b[90m{rule}\x1b[0m\r\nfooter");

        let mut vt = open(true, &input);
        let frame = vt.frame();
        let rows: Vec<String> = frame.rows.iter().map(|r| text(r)).collect();
        assert_eq!(rows[..5], ["hello", "", "> hi", "", "footer"], "the rules go, the words stay");
        for y in 1..=3 {
            assert!(frame.rows[y].iter().all(|c| c.bar && c.bg == soft), "row {y} is the bar");
        }
        assert!(!frame.rows[0].iter().chain(frame.rows[4].iter()).any(|c| c.bar), "around it isn't");
        let again = vt.frame();
        assert!(Rc::ptr_eq(&frame.rows[2], &again.rows[2]), "an unchanged row stays the same row");

        assert_eq!(text(&open(false, &input).frame().rows[1]), rule, "a shell keeps its rules");
        assert_eq!(text(&open(true, &format!("{rule}\r\n> hi")).frame().rows[0]), rule, "a rule alone stays");
        let short = "─".repeat(6);
        assert_eq!(text(&open(true, &format!("{short}\r\n> hi\r\n{short}")).frame().rows[0]), short, "short rules stay");
        let rows = open(true, &format!("{rule}\r\nold\r\n{rule}\r\nnew\r\n{rule}")).frame().rows;
        assert!(!rows[1].iter().any(|c| c.bar) && rows[3].iter().all(|c| c.bar), "only the lowest two rules");
    }

    fn drag(vt: &mut Vt, (x0, y0): (u16, u16), (x1, y1): (u16, u16)) {
        let height = f32::from(vt.rows) * 20.0;
        vt.select(Select::Press, x0, y0, f32::from(x0) * 10.0 + 1.0, f32::from(y0) * 20.0 + 5.0, 10.0, height);
        for step in [Select::Drag, Select::Release] {
            vt.select(step, x1, y1, f32::from(x1) * 10.0 + 9.0, f32::from(y1) * 20.0 + 5.0, 10.0, height);
        }
    }

    fn highlighted(vt: &mut Vt) -> Vec<(usize, String)> {
        let bg = vt.theme.selection_bg;
        vt.frame().rows.iter().enumerate().filter_map(|(y, row)| {
            let mut cells = row.iter().filter(|c| c.bg == Some(bg)).peekable();
            cells.peek()?;
            Some((y, cells.map(|c| c.text.as_str()).collect()))
        }).collect()
    }

    #[test]
    fn selection_follows_scrollback_and_new_output() {
        for agent in [false, true] {
            let mut vt = Vt::new(24, 8);
            vt.set_agent(agent);
            for line in 0..30 {
                vt.write(format!("output {line:02}\r\n").as_bytes());
            }
            vt.frame();
            drag(&mut vt, (7, 2), (8, 2));
            for (delta, row) in [(0, Some(2)), (-1, Some(3)), (-2, Some(5)), (-5, None), (4, Some(6)), (200, Some(2))] {
                vt.scroll_viewport(delta);
                assert_eq!(highlighted(&mut vt), row.map(|y| (y, "25".into())).into_iter().collect::<Vec<_>>());
                assert_eq!(vt.selection_text().as_deref(), Some("25"));
            }
            vt.write(b"more output\r\n");
            assert_eq!(highlighted(&mut vt), [(1, "25".into())]);
        }
    }

    #[test]
    fn selection_follows_program_scroll() {
        for mode in ["\x1b[?1049h", "\x1b[?1000h", "\x1b[?1049h\x1b[?1000h"] {
            let mut vt = Vt::new(24, 8);
            vt.write(mode.as_bytes());
            vt.write(b"first\r\nsecond\r\nthird\r\nfourth");
            vt.frame();
            drag(&mut vt, (0, 2), (4, 2));
            assert_eq!(highlighted(&mut vt), [(2, "third".into())]);
            vt.write(b"\x1b[Hsecond\r\nthird \r\nfourth\r\nfifth ");
            assert_eq!(highlighted(&mut vt), [(1, "third".into())]);
            assert_eq!(selection_text(vt.term, None).as_deref(), Some("third"));
            vt.write(b"\x1b[2J\x1b[Hother output");
            assert!(highlighted(&mut vt).is_empty());
            assert_eq!(vt.selection_text().as_deref(), Some("third"));
            vt.write(b"\x1b[4;1H\x1b[32mthird");
            assert_eq!(highlighted(&mut vt), [(3, "third".into())]);
            vt.clear_selection();
            vt.write(b"\x1b[Hthird");
            assert!(highlighted(&mut vt).is_empty());
            assert_eq!(vt.selection_text(), None);
        }
    }

    #[test]
    fn selection_follows_partial_program_scroll_and_keeps_the_whole_copy() {
        let mut vt = Vt::new(24, 5);
        vt.write(b"\x1b[?1049hone\r\ntwo\r\nthree\r\nfour\r\nfive");
        vt.frame();
        drag(&mut vt, (1, 1), (2, 3));
        let text = "wo\nthree\nfou";
        assert_eq!(vt.selection_text().as_deref(), Some(text));
        for (lines, visible) in [
            ("three\r\nfour\r\nfive", vec![(0, "three".into()), (1, "fou".into())]),
            ("zero\r\none\r\ntwo\r\nthree\r\nfour", vec![(2, "wo".into()), (3, "three".into()), (4, "fou".into())]),
            ("before\r\nzero\r\none\r\ntwo\r\nthree", vec![(3, "wo".into()), (4, "three".into())]),
            ("header\r\nthree\r\nfour\r\nfive\r\nstatus", vec![(1, "three".into()), (2, "fou".into())]),
            ("header\r\none\r\ntwo\r\nthree\r\nstatus", vec![(2, "wo".into()), (3, "three".into())]),
        ] {
            vt.write(format!("\x1b[2J\x1b[H{lines}").as_bytes());
            assert_eq!(highlighted(&mut vt), visible);
            assert_eq!(vt.selection_text().as_deref(), Some(text));
        }
    }

    #[test]
    fn selection_follows_wide_text_after_a_synchronized_redraw() {
        let mut vt = Vt::new(24, 6);
        vt.write("\x1b[?1049hfirst\r\nA中B\r\nlast".as_bytes());
        vt.frame();
        drag(&mut vt, (0, 1), (3, 1));
        assert_eq!(highlighted(&mut vt), [(1, "A中B".into())]);
        vt.write(b"\x1b[?2026h\x1b[2J");
        assert_eq!(highlighted(&mut vt), [(1, "A中B".into())]);
        vt.write("\x1b[4;1HA中B\x1b[?2026l".as_bytes());
        assert_eq!(highlighted(&mut vt), [(3, "A中B".into())]);
        assert_eq!(vt.frame().selection, [(3, 0, 3)]);
        assert_eq!(vt.selection_text().as_deref(), Some("A中B"));
    }

    #[test]
    fn selection_follows_a_repeated_line_using_its_neighbours() {
        let mut vt = Vt::new(24, 8);
        vt.write(b"\x1b[?1049hzero\r\none\r\nrepeat\r\ntwo\r\nrepeat\r\nthree");
        vt.frame();
        drag(&mut vt, (0, 2), (5, 2));
        vt.write(b"\x1b[2J\x1b[Hone\r\nrepeat\r\ntwo\r\nrepeat\r\nthree");
        assert_eq!(highlighted(&mut vt), [(1, "repeat".into())]);
        vt.write(b"\x1b[2J\x1b[Hrepeat\r\nrepeat");
        assert!(highlighted(&mut vt).is_empty(), "two equally likely matches");
        assert_eq!(vt.selection_text().as_deref(), Some("repeat"));
        vt.write(b"\x1b[2J\x1b[Hrepeat this\r\nsomething else");
        assert!(highlighted(&mut vt).is_empty());
        vt.write(b"\x1b[?1049l");
        assert_eq!(vt.selection_text(), None);
    }

    #[test]
    fn a_selection_shown_while_dragging_matches_the_rows_it_covers() {
        let mut vt = Vt::new(20, 6);
        vt.write(b"aaaa\r\nbbbb\r\ncccc\r\ndddd\r\neeee\r\n");
        let highlighted = |f: &Frame| f.rows.iter().map(|r| r.iter().any(|c| c.bg == Some(theme().selection_bg))).collect::<Vec<_>>();
        vt.frame();
        vt.select(Select::Press, 0, 0, 1.0, 5.0, 10.0, 20.0);
        for row in 1..5 {
            vt.select(Select::Drag, 2, row, 25.0, row as f32 * 20.0 + 5.0, 10.0, 20.0);
            vt.frame();
        }
        vt.select(Select::Drag, 2, 1, 25.0, 25.0, 10.0, 20.0);
        assert_eq!(highlighted(&vt.frame()), [true, true, false, false, false, false], "back up to row 1");
    }

    #[test]
    fn a_drag_ends_under_the_pointer_with_fractional_cells() {
        // At zoom 1.3 a cell is 9.75 px wide: the selection must end where the
        // pointer is, not run ahead of it as x grows.
        let mut vt = Vt::new(80, 2);
        let line: String = (0..80).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
        vt.write(line.as_bytes());
        let cw = 9.75;
        let x = 39.0 * cw + 6.0; // past the middle of column 39
        vt.select(Select::Press, 0, 0, 1.0, 5.0, cw, 40.0);
        vt.select(Select::Drag, 39, 0, x, 5.0, cw, 40.0);
        vt.select(Select::Release, 39, 0, x, 5.0, cw, 40.0);
        assert_eq!(vt.selection_text().as_deref(), Some(&line[..40]));
    }

    #[test]
    fn a_cell_joins_the_drag_only_past_its_middle_with_fractional_cells() {
        // Just before the middle of column 39 (9.75 px cells): 39 stays out. A
        // cell width rounded down to 9 puts the pointer past "the middle" and
        // the highlight flickers between cells as the pointer moves.
        let mut vt = Vt::new(80, 2);
        let line: String = (0..80).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
        vt.write(line.as_bytes());
        let cw = 9.75;
        let x = 39.0 * cw + 4.0;
        vt.select(Select::Press, 0, 0, 1.0, 5.0, cw, 40.0);
        vt.select(Select::Drag, 39, 0, x, 5.0, cw, 40.0);
        vt.select(Select::Release, 39, 0, x, 5.0, cw, 40.0);
        assert_eq!(vt.selection_text().as_deref(), Some(&line[..39]));
    }

    #[test]
    fn mouse_reports_the_cell_under_the_pointer_with_fractional_cells() {
        // Programs that take the mouse (pi, vim) get the pointer's cell. At
        // zoom 1.3 a cell is 11.7 px; rounded to 11 the column ran ahead.
        let mut vt = Vt::new(80, 2);
        vt.write(b"\x1b[?1000h\x1b[?1006h");
        let (cw, ch) = (11.7, 30.0);
        let x = 39.0 * cw + 5.0; // inside column 39 (1-based 40)
        let bytes = vt.encode_mouse(GHOSTTY_MOUSE_ACTION_PRESS, Some(GHOSTTY_MOUSE_BUTTON_LEFT), 0, x, 10.0, (80, 2, cw, ch), false);
        assert_eq!(String::from_utf8_lossy(&bytes), "\x1b[<0;40;1M");
    }

    #[test]
    fn mouse_hover_tracks_only_changed_cells_and_respects_button_mode() {
        let mut vt = Vt::new(80, 2);
        let size = (80, 2, 10.0, 20.0);
        vt.write(b"\x1b[?1003h\x1b[?1006h");
        assert_eq!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, None, 0, 15.0, 5.0, size, false), b"\x1b[<35;2;1M");
        assert!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, None, 0, 16.0, 5.0, size, false).is_empty());
        assert_eq!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, None, 0, 25.0, 5.0, size, false), b"\x1b[<35;3;1M");
        vt.write(b"\x1b[?1002h");
        assert!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, None, 0, 35.0, 5.0, size, false).is_empty());
        assert_eq!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, Some(GHOSTTY_MOUSE_BUTTON_LEFT), 0, 35.0, 5.0, size, true), b"\x1b[<32;4;1M");
        vt.write(b"\x1b[?1003h\x1b[?1016h");
        assert_eq!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, None, 0, 15.0, 5.0, size, false), b"\x1b[<35;15;5M");
        assert_eq!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, None, 0, 16.0, 5.0, size, false), b"\x1b[<35;16;5M");
    }

    #[test]
    fn button_motion_needs_the_views_press_ownership_gate() {
        let mut vt = Vt::new(80, 2);
        vt.write(b"\x1b[?1002h\x1b[?1006h");
        // Ghostty trusts the event's button even if this pane never saw a press.
        assert_eq!(vt.encode_mouse(GHOSTTY_MOUSE_ACTION_MOTION, Some(GHOSTTY_MOUSE_BUTTON_LEFT), 0, 35.0, 5.0, (80, 2, 10.0, 20.0), false), b"\x1b[<32;4;1M");
    }

    #[test]
    fn dragging_selects_and_copies_text() {
        let mut vt = Vt::new(20, 3);
        vt.write(b"hello world\r\nsecond");
        vt.select(Select::Press, 0, 0, 2.0, 5.0, 10.0, 60.0);
        vt.select(Select::Drag, 4, 0, 46.0, 5.0, 10.0, 60.0);
        vt.select(Select::Release, 4, 0, 46.0, 5.0, 10.0, 60.0);
        assert_eq!(vt.selection_text().as_deref(), Some("hello"));
        vt.clear_selection();
        assert_eq!(vt.selection_text(), None);
    }

    #[test]
    fn kitty_images_are_stored_placed_and_acknowledged() {
        let mut vt = Vt::new(20, 5);
        vt.resize(20, 5, 8, 16);
        // A 1x1 red PNG, transmitted and displayed, asking for a reply.
        vt.write(b"\x1b_Ga=T,f=100,i=7,q=0;iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==\x1b\\");
        let p = vt.placements();
        assert_eq!(p.len(), 1, "{p:?}");
        assert_eq!((p[0].image, p[0].col, p[0].row), (7, 0, 0));
        assert_eq!(p[0].pixel_geometry(9.75, 20.5), [0.0, 0.0, 1.0, 1.0]);
        let (w, h, bgra) = vt.image_bgra(7, p[0].source).unwrap();
        assert_eq!((w, h), (1, 1));
        assert_eq!(&bgra[..], &[0, 0, 255, 255]);
        let reply = String::from_utf8(vt.take_replies()).unwrap();
        assert!(reply.contains("i=7") && reply.contains("OK"), "{reply:?}");
    }

    fn virtual_image(vt: &mut Vt, id: u32, placement: u32) {
        use base64::Engine;
        let pixels = base64::engine::general_purpose::STANDARD.encode([255u8, 0, 0].repeat(32));
        vt.write(format!("\x1b_Ga=T,U=1,f=24,i={id},p={placement},s=8,v=4,c=8,r=4,q=2;{pixels}\x1b\\").as_bytes());
    }

    fn placeholder(row: usize, col: usize, high: Option<usize>) -> String {
        let marks = ['\u{305}', '\u{30d}', '\u{30e}', '\u{310}', '\u{312}', '\u{33d}', '\u{33e}', '\u{33f}'];
        format!("\u{10eeee}{}{}{}", marks[row], marks[col], high.map(|i| marks[i].to_string()).unwrap_or_default())
    }

    #[test]
    fn kitty_placeholders_resolve_slices_and_scroll_with_their_cells() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 8);
        virtual_image(&mut vt, 7, 0);
        vt.write(b"\x1b[38;5;7m");
        for row in 0..4 {
            for col in 0..8 {
                vt.write(placeholder(row, col, None).as_bytes());
            }
            vt.write(b"\r\n");
        }
        let frame = vt.frame();
        assert!(frame.rows.iter().flat_map(|r| r.iter()).all(|c| c.text.is_empty()));
        let p = vt.placements();
        assert_eq!(p.len(), 4, "{p:?}");
        for (row, p) in p.iter().enumerate() {
            assert_eq!((p.image, p.col, p.row, p.width, p.height), (7, 0, row as i32, 64, 8));
            assert_eq!(p.source, [0, row as u32, 8, 1]);
            assert_eq!(p.pixel_geometry(9.75, 20.5), [0.0, row as f32 * 20.5, 78.0, 20.5]);
        }
        vt.write(b"\x1b[6;1H\n\n");
        vt.frame();
        let p = vt.placements();
        assert_eq!(p.len(), 2, "{p:?}");
        assert_eq!((p[0].row, p[0].source), (0, [0, 2, 8, 1]));
        assert_eq!((p[1].row, p[1].source), (1, [0, 3, 8, 1]));
    }

    #[test]
    fn kitty_placeholders_support_partial_runs_and_omitted_diacritics() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 8);
        virtual_image(&mut vt, 7, 0);
        vt.write(b"\x1b[38;5;7m");
        vt.write(format!("{}\u{10eeee}  {}", placeholder(2, 3, None), placeholder(2, 7, None)).as_bytes());
        let p = vt.placements();
        assert_eq!(p.len(), 2, "{p:?}");
        assert_eq!((p[0].col, p[0].width, p[0].source), (0, 16, [3, 2, 2, 1]));
        assert_eq!((p[1].col, p[1].width, p[1].source), (4, 8, [7, 2, 1, 1]));
    }

    #[test]
    fn kitty_placeholders_decode_ids_before_theme_and_contrast() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 8);
        virtual_image(&mut vt, 0x01020304, 0x050607);
        virtual_image(&mut vt, 263, 0);
        let mut theme = vt.theme.clone();
        theme.minimum_contrast = 21.0;
        theme.palette16[7] = Rgb(255, 0, 0);
        vt.set_theme(theme);
        vt.write(b"\x1b[38;2;2;3;4;58;2;5;6;7m");
        vt.write(placeholder(1, 2, Some(1)).as_bytes());
        vt.write(b"\x1b[59;38;2;0;1;7m");
        vt.write(placeholder(3, 4, None).as_bytes());
        vt.frame();
        let p = vt.placements();
        assert_eq!(p.len(), 2, "{p:?}");
        assert_eq!((p[0].image, p[0].source), (0x01020304, [2, 1, 1, 1]));
        assert_eq!((p[1].image, p[1].source), (263, [4, 3, 1, 1]));
    }

    #[test]
    fn kitty_placeholders_without_images_never_draw_text_or_decorations() {
        let mut vt = Vt::new(20, 6);
        vt.write("\x1b[4;9m\u{10eeee}\u{305}\u{30d}".as_bytes());
        let frame = vt.frame();
        let c = &frame.rows[0][0];
        assert!(c.text.is_empty() && !c.underline && !c.strike);
        assert!(vt.placements().is_empty());
    }

    #[test]
    fn kitty_placeholder_cache_tracks_writes_resize_and_viewport() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 8);
        virtual_image(&mut vt, 7, 0);
        vt.write(b"\x1b[38;5;7m");
        vt.write(placeholder(0, 0, None).as_bytes());
        let first = vt.placements();
        assert_eq!(first, vt.placements());
        assert!(vt.placements_cache.borrow().is_some());
        vt.resize(20, 6, 16, 16);
        assert!(vt.placements_cache.borrow().is_none());
        assert_eq!(vt.placements()[0].width, 16);
        vt.write(b"\x1b[6;1H\n\n");
        assert!(vt.placements().is_empty());
        vt.scroll_viewport(-2);
        assert_eq!(vt.placements().len(), 1);
        vt.scroll_to_bottom();
        assert!(vt.placements().is_empty());
        vt.scroll_viewport(-2);
        assert_eq!(vt.placements().len(), 1);
        vt.write(b"\x1b_Ga=d,d=I,i=7,q=2\x1b\\");
        assert!(vt.placements().is_empty());
    }

    #[test]
    fn kitty_placeholders_repeat_enlarged_source_pixels_without_holes() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 8);
        vt.write(b"\x1b_Ga=T,U=1,f=24,i=7,s=1,v=1,c=4,r=4,q=2;/wAA\x1b\\\x1b[38;5;7m");
        for row in 0..4 {
            for col in 0..4 {
                vt.write(placeholder(row, col, None).as_bytes());
            }
            vt.write(b"\r\n");
        }
        let placements = vt.placements();
        assert_eq!(placements.len(), 4);
        for p in placements {
            assert_eq!(p.source, [0, 0, 1, 1]);
            assert_eq!((p.width, p.height), (32, 8));
        }
    }

    #[test]
    fn kitty_placeholders_use_the_fixed_layer_below_nonnegative_direct_images() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 8);
        virtual_image(&mut vt, 7, 1);
        vt.write(b"\x1b_Ga=p,U=1,i=7,p=1,c=8,r=4,z=10,q=2\x1b\\\x1b[38;5;7m");
        vt.write(placeholder(0, 0, None).as_bytes());
        vt.write(b"\x1b[H\x1b_Ga=T,f=24,i=8,s=1,v=1,z=1,q=2;/wAA\x1b\\");
        let placements = vt.placements();
        assert_eq!(placements.len(), 2);
        assert_eq!((placements[0].image, placements[0].z), (7, -1));
        assert_eq!((placements[1].image, placements[1].z), (8, 1));
    }

    #[test]
    fn kitty_placeholder_diacritics_match_the_vendored_table() {
        assert_eq!(kitty_placeholder_diacritic_index(0x305), Some(0));
        assert_eq!(kitty_placeholder_diacritic_index(0x1d244), Some(296));
        assert_eq!(kitty_placeholder_diacritic_index(0x301), None);
    }

    #[test]
    fn kitty_placeholders_center_images_without_stretching() {
        let mut vt = Vt::new(20, 6);
        vt.resize(20, 6, 8, 20);
        virtual_image(&mut vt, 7, 0);
        vt.write(b"\x1b[38;5;7m");
        vt.write(placeholder(1, 0, None).as_bytes());
        vt.write(placeholder(1, 1, None).as_bytes());
        let p = vt.placements();
        assert_eq!(p.len(), 1, "{p:?}");
        assert_eq!(p[0].source, [0, 0, 2, 2]);
        assert_eq!((p[0].width, p[0].height, p[0].offset), (16, 16, [0, 4]));
    }

    #[test]
    fn links_follow_wrapped_lines() {
        let mut vt = Vt::new(20, 4);
        vt.write(b"go https://example.com/a/long/path ok");
        let hit = vt.link_at(5, 1, find).unwrap();
        assert_eq!(hit.target, "https://example.com/a/long/path");
        assert_eq!(hit.spans, vec![(0, 3, 19), (1, 0, 13)]);
        assert_eq!(vt.link_at(1, 0, find), None);
        assert_eq!(vt.link_at(16, 1, find), None);
    }

    #[test]
    fn windows_paths_follow_wrapped_lines() {
        let find = |text: &str, at: usize| crate::links::find(PathStyle::Windows, text, at);
        let mut vt = Vt::new(12, 4);
        vt.write(br"Update(python\tools\x.py) ok");
        let hit = vt.link_at(2, 1, find).unwrap();
        assert_eq!(hit.target, r"python\tools\x.py");
        assert_eq!(hit.spans, vec![(0, 7, 11), (1, 0, 11)]);
        assert_eq!(vt.link_at(0, 2, find), None, "the closing paren");
        let mut vt = Vt::new(10, 3);
        vt.write(br"C:\Users\Kavex Barakzai\x.py then");
        let hit = vt.link_at(1, 1, find).unwrap();
        assert_eq!(hit.target, r"C:\Users\Kavex Barakzai\x.py");
    }

    #[test]
    fn links_wrapped_out_of_view_keep_their_whole_text() {
        let mut vt = Vt::new(10, 2);
        vt.write(b"https://example.com/abcdefgh");
        // Three rows of link on a two-row screen: the first scrolled away.
        let hit = vt.link_at(2, 0, find).unwrap();
        assert_eq!(hit.target, "https://example.com/abcdefgh");
        assert_eq!(hit.spans, vec![(0, 0, 9), (1, 0, 7)]);
    }

    #[test]
    fn frames_say_which_rows_wrap() {
        let mut vt = Vt::new(10, 3);
        vt.write(b"0123456789abc\r\nend");
        assert_eq!(vt.frame().wraps, [true, false, false]);
    }

    #[test]
    fn marked_links_open_their_uri() {
        let mut vt = Vt::new(30, 2);
        vt.write(b"see \x1b]8;;https://herdr.dev\x1b\\the docs\x1b]8;;\x1b\\ now");
        let hit = vt.link_at(6, 0, find).unwrap();
        assert_eq!(hit.target, "https://herdr.dev");
        assert_eq!(hit.spans, vec![(0, 4, 11)]);
        assert_eq!(vt.link_at(13, 0, find), None);
    }

    #[test]
    fn osc52_writes_are_decoded_and_bounded() {
        use base64::Engine;
        let mut vt = Vt::new(80, 24);
        vt.write(b"\x1b]52;c;aGVs");
        assert_eq!(vt.take_clipboard(), [None, None]);
        vt.write(b"bG8=\x07");
        assert_eq!(vt.take_clipboard(), [Some("hello".into()), None]);
        vt.write(b"\x1b]52;c;8J+YgA==\x1b\\");
        assert_eq!(vt.take_clipboard(), [Some("😀".into()), None]);
        for selector in b"01234567" {
            vt.write(format!("\x1b]52;{};aGk=\x07", *selector as char).as_bytes());
            assert_eq!(vt.take_clipboard(), [Some("hi".into()), None]);
        }
        vt.write(b"\x1b]52;p;aGk=\x07");
        let expected = if cfg!(target_os = "linux") { Some("hi".into()) } else { None };
        assert_eq!(vt.take_clipboard(), [None, expected]);
        for sequence in [b"\x1b]52;c;?\x07".as_slice(), b"\x1b]52;c;%%%\x07", b"\x1b]52;c;/w==\x07", b"\x1b]52;s;aGk=\x07"] {
            vt.write(sequence);
            assert_eq!(vt.take_clipboard(), [None, None]);
            assert!(vt.take_replies().is_empty());
        }
        let limit = base64::engine::general_purpose::STANDARD.encode(vec![b'x'; MAX_CLIPBOARD_BYTES]);
        vt.write(format!("\x1b]52;c;{limit}\x07").as_bytes());
        assert_eq!(vt.take_clipboard()[0].as_ref().map(String::len), Some(MAX_CLIPBOARD_BYTES));
        let huge = base64::engine::general_purpose::STANDARD.encode(vec![b'x'; MAX_CLIPBOARD_BYTES + 1]);
        vt.write(format!("\x1b]52;c;{huge}\x07").as_bytes());
        assert_eq!(vt.take_clipboard(), [None, None]);
        vt.write(b"\x1b]52;c;b2s=\x07");
        assert_eq!(vt.take_clipboard(), [Some("ok".into()), None]);
        vt.allow_clipboard_write(false);
        vt.write(b"\x1b]52;c;aGk=\x07");
        assert_eq!(vt.take_clipboard(), [None, None]);
        vt.allow_clipboard_write(true);
        vt.write(b"\x1b]52;c;YQ==\x07\x1b]52;c;Yg==\x07");
        assert_eq!(vt.take_clipboard(), [Some("b".into()), None]);
        vt.write(b"\x1b]52;c;YQ==\x07\x1b]52;c;\x07");
        assert_eq!(vt.take_clipboard(), [Some(String::new()), None]);
        vt.write(b"\x1b]52;p;\x1b\\");
        let expected = if cfg!(target_os = "linux") { Some(String::new()) } else { None };
        assert_eq!(vt.take_clipboard(), [None, expected]);
    }

    #[test]
    fn title_is_reported_once() {
        let mut vt = Vt::new(20, 3);
        vt.write(b"\x1b]2;hello\x07");
        assert_eq!(vt.take_title().as_deref(), Some("hello"));
        assert_eq!(vt.take_title(), None);
    }
}

#[cfg(test)]
mod note_tests {
    use super::*;

    #[test]
    fn a_note_reveals_its_exact_occurrence_even_when_the_quote_is_repeated() {
        let mut vt = Vt::new(24, 4);
        vt.write(b"first quote\r\n");
        let first = vt.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 0, 0).unwrap();
        let end = vt.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 10, 0).unwrap();
        let selection = GhosttySelection {
            size: std::mem::size_of::<GhosttySelection>(),
            start: first,
            end,
            ..Default::default()
        };
        unsafe { ghostty_terminal_set(vt.term, GHOSTTY_TERMINAL_OPT_SELECTION, (&selection as *const GhosttySelection).cast()) };
        let anchor = vt.note_anchor().unwrap();
        vt.clear_selection();
        vt.write(b"line two\r\nline three\r\nline four\r\nfirst quote\r\nend\r\n");

        assert!(!vt.reveal_note(None, "first quote"));
        assert!(vt.reveal_note(Some(&anchor), "first quote"));
        assert_eq!(vt.selection_text().as_deref(), Some("first quote"));
        let top = vt.grid_ref(GHOSTTY_POINT_TAG_VIEWPORT, 0, 0).unwrap();
        let mut point = GhosttyPointCoordinate::default();
        assert_eq!(unsafe { ghostty_terminal_point_from_grid_ref(vt.term, &top, GHOSTTY_POINT_TAG_SCREEN, &mut point) }, GHOSTTY_SUCCESS);
        assert_eq!(point.y, 0);
    }

    #[test]
    fn losing_a_known_mark_does_not_jump_to_another_occurrence() {
        let mut vt = Vt::new(24, 4);
        vt.write(b"same quote");
        let selection = GhosttySelection {
            size: std::mem::size_of::<GhosttySelection>(),
            start: vt.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 0, 0).unwrap(),
            end: vt.grid_ref(GHOSTTY_POINT_TAG_SCREEN, 9, 0).unwrap(),
            ..Default::default()
        };
        unsafe { ghostty_terminal_set(vt.term, GHOSTTY_TERMINAL_OPT_SELECTION, (&selection as *const GhosttySelection).cast()) };
        let anchor = vt.note_anchor().unwrap();
        vt.clear_selection();
        vt.write(b"\x1b[1;1Hother text\r\nsame quote");
        assert!(!vt.reveal_note(Some(&anchor), "same quote"));
        assert!(vt.reveal_note(None, "same quote"));
    }

    #[test]
    fn a_unique_retained_quote_can_be_revealed_without_a_saved_marker() {
        let mut vt = Vt::new(24, 4);
        vt.write(b"the original line\r\nline two\r\nline three\r\nline four\r\nline five\r\n");
        assert!(!vt.reveal_note(None, "a line that isn't there"));
        assert!(vt.reveal_note(None, "the original line"));
        assert_eq!(vt.selection_text().as_deref(), Some("the original line"));
    }
}
