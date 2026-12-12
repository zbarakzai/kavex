//! A program that owns scrolling can redraw different text over the same
//! grid cells. Ghostty tracks the cells for us in normal shell scrollback.
//! Here we also need to recognize the selected lines after a repaint.
use super::*;

type Row = Rc<Vec<Cell>>;

struct SelectedRow {
    cells: Row,
    left: u16,
    right: u16,
}

pub(super) struct Selection {
    pub(super) text: String,
    pub(super) alternate: bool,
    pub(super) dirty: bool,
    rows: Vec<SelectedRow>,
    above: Option<Row>,
    below: Option<Row>,
}

impl Selection {
    pub(super) fn capture(vt: &mut Vt) -> Option<Self> {
        let text = selection_text(vt.term, None)?;
        let frame = vt.viewport_frame();
        let top = usize::from(frame.selection.first()?.0);
        let bottom = usize::from(frame.selection.last()?.0);
        Some(Self {
            text,
            alternate: vt.alt_screen(),
            dirty: false,
            rows: frame.selection.into_iter().map(|(y, left, right)| SelectedRow {
                cells: frame.rows[y as usize].clone(), left, right,
            }).collect(),
            above: top.checked_sub(1).map(|y| frame.rows[y].clone()),
            below: frame.rows.get(bottom + 1).cloned(),
        })
    }

    /// Try each vertical position. A header or status bar can cover the
    /// ends of a selection. Never highlight across a gap of unrelated text.
    fn visible_rows(&self, frame: &Frame, top: isize) -> Option<std::ops::Range<usize>> {
        let first = (-top).max(0) as usize;
        let end = self.rows.len().min((frame.rows.len() as isize - top) as usize);
        let matches = |&i: &usize| same_text(&self.rows[i].cells, &frame.rows[(top + i as isize) as usize]);
        let start = (first..end).find(matches)?;
        let last = (start..end).rfind(matches)?;
        if (start + 1..last).any(|i| !matches(&i)) || !self.rows[start..=last].iter().any(|row| has_text(&row.cells)) {
            return None;
        }
        Some(start..last + 1)
    }

    /// Prefer the longest match, using adjacent lines to disambiguate
    /// repeated text. If there's still a tie, wait for more context.
    pub(super) fn relocate(&self, frame: &Frame) -> Option<Spans> {
        // A cursor blink or output elsewhere can leave all selected rows untouched.
        if frame.selection.len() == self.rows.len()
            && frame.selection.iter().zip(&self.rows).all(|(&(y, ..), row)| Rc::ptr_eq(&frame.rows[y as usize], &row.cells))
        {
            return None;
        }
        let mut best = (0, 0);
        let mut found = None;
        let height = self.rows.len() as isize;
        for top in 1 - height..frame.rows.len() as isize {
            let Some(visible) = self.visible_rows(frame, top) else { continue };
            let neighbour = |old: &Option<Row>, y: isize| {
                old.as_ref().zip(frame.rows.get(y as usize)).is_some_and(|(a, b)| has_text(a) && same_text(a, b))
            };
            let context = usize::from(neighbour(&self.above, top - 1)) + usize::from(neighbour(&self.below, top + height));
            let score = (visible.len(), context);
            if score > best {
                best = score;
                found = Some((top, visible));
            } else if score == best {
                found = None;
            }
        }
        let mut spans = Spans::new();
        if let Some((top, visible)) = found {
            for i in visible {
                let SelectedRow { left, right, .. } = self.rows[i];
                spans.push(((top + i as isize) as u16, left, right));
            }
        }
        (frame.selection != spans).then_some(spans)
    }
}

fn has_text(row: &Row) -> bool {
    row.iter().any(|cell| !cell.text.trim().is_empty())
}

// A repaint may change colours or replace erased cells with explicit spaces.
fn same_text(a: &Row, b: &Row) -> bool {
    fn text(cell: &Cell) -> &str { if cell.text.is_empty() { " " } else { cell.text.as_str() } }
    Rc::ptr_eq(a, b) || (a.len() == b.len() && a.iter().zip(b.iter()).all(|(a, b)| {
        a.wide == b.wide && text(a) == text(b)
    }))
}

impl Vt {
    /// Rebuild both references on the current grid. Keep the complete text
    /// available for Copy even when only part of the range is on screen.
    pub(super) fn set_visible_selection(&self, spans: Spans) {
        let range = spans.first().zip(spans.last()).and_then(|(&(top, left, _), &(bottom, _, right))| {
            Some(GhosttySelection {
                size: std::mem::size_of::<GhosttySelection>(),
                start: self.grid_ref(GHOSTTY_POINT_TAG_VIEWPORT, left, top.into())?,
                end: self.grid_ref(GHOSTTY_POINT_TAG_VIEWPORT, right, bottom.into())?,
                ..Default::default()
            })
        });
        let ptr = range.as_ref().map_or(std::ptr::null(), |s| (s as *const GhosttySelection).cast());
        unsafe { ghostty_terminal_set(self.term, GHOSTTY_TERMINAL_OPT_SELECTION, ptr) };
    }
}
