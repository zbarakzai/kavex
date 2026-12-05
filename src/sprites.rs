//! Box drawing and block characters drawn as shapes that fill their cell
//! exactly, as Ghostty does. Font glyphs for these rarely span the whole
//! cell, so tables get gaps between rows and block art gets seams.

use gpui::{Bounds, Hsla, PathBuilder, Pixels, Window, fill, point, px, size};

/// Per direction (up, right, down, left): 0 none, 1 light, 2 heavy, 3 double.
fn lines(c: char) -> Option<[u8; 4]> {
    const LIGHT_HEAVY: &[u8] = b"\
        010102021010202001010202101020200101020210102020\
        011002100120022000110012002100221100120021002200\
        100110022001200211101210211011202120221012202220\
        101110122011102120212012102220220111011202110212\
        012101220221022211011102120112022101210222012202\
        111111121211121221111121212121122211112212212212\
        12222122222122220101020210102020";
    const DOUBLE: &[u8] = b"\
        030330300310013003300013003100331300310033001003\
        300130031310313033301013303130330313013103331303\
        310133031313313133330110001110011100";
    const SINGLES: &[u8] = b"000110000100001000022000020000200201102001022010";
    let code = c as u32;
    let (table, base) = match code {
        0x2500..=0x254F => (LIGHT_HEAVY, 0x2500),
        0x2550..=0x2570 => (DOUBLE, 0x2550),
        0x2574..=0x257F => (SINGLES, 0x2574),
        _ => return None,
    };
    let off = ((code - base) as usize) * 4;
    let word = table.get(off..off + 4)?;
    Some([word[0] - b'0', word[1] - b'0', word[2] - b'0', word[3] - b'0'])
}

/// Rectangles in cell fractions (x0, y0, x1, y1), count (1..=3), and alpha, for block elements.
fn blocks(c: char) -> Option<([[f32; 4]; 3], usize, f32)> {
    let e = 1.0 / 8.0;
    let one = |x0: f32, y0: f32, x1: f32, y1: f32, a: f32| ([[x0, y0, x1, y1], [0.0; 4], [0.0; 4]], 1, a);
    let quads = |ul: bool, ur: bool, ll: bool, lr: bool| {
        let mut rects = [[0.0f32; 4]; 3];
        let mut n = 0usize;
        if ul { rects[n] = [0.0, 0.0, 0.5, 0.5]; n += 1; }
        if ur { rects[n] = [0.5, 0.0, 1.0, 0.5]; n += 1; }
        if ll { rects[n] = [0.0, 0.5, 0.5, 1.0]; n += 1; }
        if lr { rects[n] = [0.5, 0.5, 1.0, 1.0]; n += 1; }
        (rects, n, 1.0)
    };
    Some(match c {
        '▀' => one(0.0, 0.0, 1.0, 0.5, 1.0),
        '▁'..='█' => {
            let n = (c as u32 - '▁' as u32 + 1) as f32;
            one(0.0, 1.0 - n * e, 1.0, 1.0, 1.0)
        }
        '▉'..='▏' => {
            let n = (8 - (c as u32 - '▉' as u32 + 1)) as f32;
            one(0.0, 0.0, n * e, 1.0, 1.0)
        }
        '▐' => one(0.5, 0.0, 1.0, 1.0, 1.0),
        '░' => one(0.0, 0.0, 1.0, 1.0, 0.25),
        '▒' => one(0.0, 0.0, 1.0, 1.0, 0.5),
        '▓' => one(0.0, 0.0, 1.0, 1.0, 0.75),
        '▔' => one(0.0, 0.0, 1.0, e, 1.0),
        '▕' => one(1.0 - e, 0.0, 1.0, 1.0, 1.0),
        '▖' => quads(false, false, true, false),
        '▗' => quads(false, false, false, true),
        '▘' => quads(true, false, false, false),
        '▙' => quads(true, false, true, true),
        '▚' => quads(true, false, false, true),
        '▛' => quads(true, true, true, false),
        '▜' => quads(true, true, false, true),
        '▝' => quads(false, true, false, false),
        '▞' => quads(false, true, true, false),
        '▟' => quads(false, true, true, true),
        _ => return None,
    })
}

/// ⏺ (Claude Code marks every step with it): few terminal fonts have it, and
/// the fallback may draw nothing.
const RECORD: char = '\u{23FA}';

#[inline]
pub fn is_sprite(text: &str) -> bool {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes[0] < 0x80 {
        return false;
    }
    let mut chars = text.chars();
    match (chars.next(), chars.next()) {
        (Some(c), None) => matches!(c as u32, 0x2500..=0x2570 | 0x2574..=0x259F | 0xE0B0..=0xE0BF | 0x23FA),
        _ => false,
    }
}

/// Paints `text` (one sprite character) into `cell`, snapped to device pixels.
pub fn paint(text: &str, cell: Bounds<Pixels>, color: Hsla, window: &mut Window) {
    let Some(c) = text.chars().next() else { return };
    let scale = window.scale_factor();
    let snap = |v: f32| (v * scale).round() / scale;
    let (x, y, w, h) = (f32::from(cell.origin.x), f32::from(cell.origin.y), f32::from(cell.size.width), f32::from(cell.size.height));
    let mut rect = |x0: f32, y0: f32, x1: f32, y1: f32, color: Hsla| {
        let (x0, y0, x1, y1) = (snap(x0), snap(y0), snap(x1), snap(y1));
        if x1 > x0 && y1 > y0 {
            window.paint_quad(fill(Bounds::new(point(px(x0), px(y0)), size(px(x1 - x0), px(y1 - y0))), color));
        }
    };

    if c == RECORD {
        let d = snap((w * 0.62).min(h * 0.5));
        let (x0, y0) = (snap(x + (w - d) / 2.0), snap(y + (h - d) / 2.0));
        window.paint_quad(fill(Bounds::new(point(px(x0), px(y0)), size(px(d), px(d))), color).corner_radii(px(d / 2.0)));
        return;
    }
    if ('\u{E0B0}'..='\u{E0BF}').contains(&c) {
        let line = (w / 8.0).round().max(1.0 / scale);
        powerline(c, (x, y, w, h), line, color, window);
        return;
    }
    if let Some((rects, count, alpha)) = blocks(c) {
        let mut color = color;
        color.a *= alpha;
        for &[x0, y0, x1, y1] in &rects[..count] {
            rect(x + x0 * w, y + y0 * h, x + x1 * w, y + y1 * h, color);
        }
        return;
    }
    let Some(dirs) = lines(c) else { return };
    let light = (w / 8.0).round().max(1.0 / scale);
    let thick = |k: u8| if k == 2 { light * 2.0 } else { light };
    let (cx, cy) = (snap(x + w / 2.0), snap(y + h / 2.0));
    // Where a line along an arm starts, measured from the center toward the
    // arm: `before` and `after` are the crossing arms on this line's side and
    // the other side. Negative reaches past the center so joins close.
    let cover = |k: u8| if k == 3 { light * 1.5 } else { thick(k) / 2.0 };
    let start = |before: u8, after: u8, double: bool| -> f32 {
        match (before, after) {
            // A double line stops at a double crossing on its side (inner corner).
            (3, _) if double => light / 2.0,
            (0, 0) => 0.0,
            (0, k) | (k, _) => -cover(k),
        }
    };
    // Arms: (direction, sign along the axis, horizontal?).
    for (i, sign, horizontal) in [(0usize, -1.0f32, false), (1, 1.0, true), (2, 1.0, false), (3, -1.0, true)] {
        let k = dirs[i];
        if k == 0 {
            continue;
        }
        // The crossing arms on each side of this arm (up/down for a horizontal arm).
        let (side_a, side_b) = if horizontal { (dirs[0], dirs[2]) } else { (dirs[3], dirs[1]) };
        let (lines, count): ([(f32, f32, u8, u8); 2], usize) = if k == 3 {
            ([(-light, light, side_a, side_b), (light, light, side_b, side_a)], 2)
        } else {
            let (a, b) = if side_a >= side_b { (side_a, side_b) } else { (side_b, side_a) };
            ([(0.0, thick(k), a, b), (0.0, 0.0, 0, 0)], 1)
        };
        for &(off, t, before, after) in &lines[..count] {
            let near = start(before, after, k == 3);
            let (c, edge) = if horizontal { (cx, if sign > 0.0 { x + w } else { x }) } else { (cy, if sign > 0.0 { y + h } else { y }) };
            let from = c + sign * near;
            let (a0, a1) = if sign > 0.0 { (from, edge) } else { (edge, from) };
            if horizontal {
                rect(a0, cy + off - t / 2.0, a1, cy + off + t / 2.0, color);
            } else {
                rect(cx + off - t / 2.0, a0, cx + off + t / 2.0, a1, color);
            }
        }
    }
}

/// Nerd Font powerline separators (U+E0B0..E0BF): arrows, half circles and
/// slants, drawn to fill the cell exactly as Ghostty does. Fonts that have
/// them rarely match the cell, and fonts that don't fall back to whatever
/// font has those codes (on Linux, sometimes digits).
fn powerline(c: char, (x, y, w, h): (f32, f32, f32, f32), line: f32, color: Hsla, window: &mut Window) {
    let solid = (c as u32).is_multiple_of(2);
    // A solid shape reaches a device pixel past its cell's sides, so its flat
    // edge meets the neighbor's color without an anti-aliased seam.
    let ext = if solid { 1.0 / window.scale_factor() } else { 0.0 };
    let p = |px_: f32, py_: f32| point(px(x + px_ * w + (px_ - 0.5) * 2.0 * ext), px(y + py_ * h));
    let mut path = if solid { PathBuilder::fill() } else { PathBuilder::stroke(px(line)) };
    // Half an ellipse filling the cell: four quarter arcs as cubics.
    const K: f32 = 0.552_284_8;
    match c {
        '\u{E0B0}' | '\u{E0B1}' => path.add_polygon(&[p(0.0, 0.0), p(1.0, 0.5), p(0.0, 1.0)], solid),
        '\u{E0B2}' | '\u{E0B3}' => path.add_polygon(&[p(1.0, 0.0), p(0.0, 0.5), p(1.0, 1.0)], solid),
        '\u{E0B4}' | '\u{E0B5}' => {
            path.move_to(p(0.0, 0.0));
            path.cubic_bezier_to(p(1.0, 0.5), p(K, 0.0), p(1.0, 0.5 - K / 2.0));
            path.cubic_bezier_to(p(0.0, 1.0), p(1.0, 0.5 + K / 2.0), p(K, 1.0));
            if solid {
                path.close();
            }
        }
        '\u{E0B6}' | '\u{E0B7}' => {
            path.move_to(p(1.0, 0.0));
            path.cubic_bezier_to(p(0.0, 0.5), p(1.0 - K, 0.0), p(0.0, 0.5 - K / 2.0));
            path.cubic_bezier_to(p(1.0, 1.0), p(0.0, 0.5 + K / 2.0), p(1.0 - K, 1.0));
            if solid {
                path.close();
            }
        }
        '\u{E0B8}' => path.add_polygon(&[p(0.0, 0.0), p(1.0, 1.0), p(0.0, 1.0)], true),
        '\u{E0BA}' => path.add_polygon(&[p(1.0, 0.0), p(1.0, 1.0), p(0.0, 1.0)], true),
        '\u{E0BC}' => path.add_polygon(&[p(0.0, 0.0), p(1.0, 0.0), p(0.0, 1.0)], true),
        '\u{E0BE}' => path.add_polygon(&[p(0.0, 0.0), p(1.0, 0.0), p(1.0, 1.0)], true),
        '\u{E0B9}' | '\u{E0BF}' => path.add_polygon(&[p(0.0, 0.0), p(1.0, 1.0)], false),
        _ => path.add_polygon(&[p(0.0, 1.0), p(1.0, 0.0)], false), // E0BB, E0BD
    }
    if let Ok(path) = path.build() {
        window.paint_path(path, color);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tables_cover_their_ranges() {
        assert_eq!(lines('─'), Some([0, 1, 0, 1]));
        assert_eq!(lines('┼'), Some([1, 1, 1, 1]));
        assert_eq!(lines('╋'), Some([2, 2, 2, 2]));
        assert_eq!(lines('┌'), Some([0, 1, 1, 0]));
        assert_eq!(lines('┘'), Some([1, 0, 0, 1]));
        assert_eq!(lines('╏'), Some([2, 0, 2, 0]));
        assert_eq!(lines('╔'), Some([0, 3, 3, 0]));
        assert_eq!(lines('╬'), Some([3, 3, 3, 3]));
        assert_eq!(lines('╭'), Some([0, 1, 1, 0]));
        assert_eq!(lines('╰'), Some([1, 1, 0, 0]));
        assert_eq!(lines('╱'), None);
        assert_eq!(lines('╿'), Some([2, 0, 1, 0]));
        for c in ('\u{2500}'..='\u{2570}').chain('\u{2574}'..='\u{257F}') {
            assert!(lines(c).is_some(), "{c} has no entry");
        }
        for c in '\u{2580}'..='\u{259F}' {
            assert!(blocks(c).is_some(), "{c} has no entry");
        }
    }
}
