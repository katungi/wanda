//! The pixel rings the onboarding answers with: stripes of the icon's colors that run outwards from what the user
//! pressed, in cells too large to be smooth. They bring another icon's colors, cover one step to uncover the next, fill a
//! chosen card, and keep moving slowly in the strip at its end.

use std::ops::Range;

use gpui::{Bounds, Pixels, Rgba, Window, point, px, size};

use super::palette::{Palette, rgba};
use super::timeline::smoothstep;

/// The stripes repeat after this many cells.
const PERIOD: i32 = 24;
const WINDOW_CELL: f32 = 10.;
const CARD_CELL: f32 = 6.;
/// How long the stripes stand still, in milliseconds. Over the whole window they move slowly enough not to flash.
const WINDOW_TICK_MS: f32 = 90.;
const CARD_TICK_MS: f32 = 55.;
pub const STRIP_TICK_MS: f32 = 160.;
/// When the strip starts to grow into a card that was chosen, and how long that takes.
const STRIP_AT: f32 = 700.;
const STRIP_GROWS_MS: f32 = 350.;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Tone {
    /// Where the rings have passed.
    Inner,
    Hi,
    Ink,
    Pop,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Shape {
    Round,
    /// Straight edges, for surfaces much wider than high.
    Slant,
}

/// The stripe `step` cells out.
fn stripe(step: i32) -> Tone {
    match step.rem_euclid(PERIOD) {
        0 | 1 => Tone::Pop,
        step if step % 4 < 2 => Tone::Ink,
        _ => Tone::Hi,
    }
}

/// Fast at first, then slower.
fn ease(t: f32) -> f32 {
    1. - (1. - t.clamp(0., 1.)).powi(3)
}

fn ticks(now: f32, length: f32) -> i32 {
    (now / length).floor() as i32
}

/// The rings at one moment, in pixels from the corner of what they run over.
#[derive(Clone, Copy, Debug)]
pub struct Rings {
    origin: [f32; 2],
    cell: f32,
    shape: Shape,
    /// How far the rings are, and how far what follows them is.
    reach: f32,
    cleared: f32,
    tick: i32,
}

impl Rings {
    /// Those that bring another icon's colors to a window whose corners are `far` apart, `elapsed` after the press.
    pub fn repaint(origin: [f32; 2], far: f32, elapsed: f32, now: f32) -> Self {
        let far = far * 1.05;
        Self { origin, cell: WINDOW_CELL, shape: Shape::Round, reach: ease(elapsed / 750.) * far, cleared: smoothstep((elapsed - 180.) / 800.) * far, tick: ticks(now, WINDOW_TICK_MS) }
    }

    /// Those that cover the window by [`super::timeline::STEP_COVER_MS`] and then leave it.
    pub fn sweep(origin: [f32; 2], far: f32, elapsed: f32, now: f32) -> Self {
        use super::timeline::{STEP_COVER_MS, STEP_SWEEP_MS};
        let far = far * 1.05;
        let leaves = smoothstep((elapsed - STEP_COVER_MS) / (STEP_SWEEP_MS - STEP_COVER_MS - 20.));
        Self { origin, cell: WINDOW_CELL, shape: Shape::Round, reach: ease(elapsed / STEP_COVER_MS) * far, cleared: leaves * far, tick: ticks(now, WINDOW_TICK_MS) }
    }

    /// Those that fill or empty a card of `width`.
    pub fn burst(origin: [f32; 2], width: f32, elapsed: f32, now: f32) -> Self {
        let span = width * 1.15;
        Self { origin, cell: CARD_CELL, shape: Shape::Slant, reach: ease(elapsed / 420.) * span, cleared: smoothstep((elapsed - 330.) / 620.) * span, tick: ticks(now, CARD_TICK_MS) }
    }

    fn tone(&self, column: i32, row: i32) -> Option<Tone> {
        let from = |cell: i32, origin: f32| (cell as f32 - (origin / self.cell).round()).abs();
        let (x, y) = (from(column, self.origin[0]), from(row, self.origin[1]));
        let steps = match self.shape {
            Shape::Round => x.hypot(y),
            Shape::Slant => x + y * 0.5,
        }
        .floor();
        let distance = steps * self.cell;
        if distance >= self.reach {
            return None;
        }
        Some(if distance < self.cleared { Tone::Inner } else { stripe(steps as i32 - self.tick) })
    }

    /// Paints them over `bounds`, with `inner` behind them, or nothing where they have passed.
    pub fn paint(&self, bounds: Bounds<Pixels>, inner: Option<Rgba>, palette: &Palette, window: &mut Window) {
        let (columns, rows) = (cells(bounds.size.width, self.cell), cells(bounds.size.height, self.cell));
        let [hi, ink, pop] = [palette.hi, palette.ink, palette.pop].map(|color| rgba(color, 1.));
        let origin = [bounds.origin.x, bounds.origin.y].map(|at| f32::from(at).floor());
        let mut tones = Vec::with_capacity(columns as usize);
        window.paint_layer(bounds, |window| {
            for row in 0..rows {
                tones.clear();
                tones.extend((0..columns).map(|column| self.tone(column, row)));
                let mut paint = |cells: Range<usize>, color: Rgba| {
                    let at = point(px(origin[0] + cells.start as f32 * self.cell), px(origin[1] + row as f32 * self.cell));
                    window.paint_quad(gpui::fill(Bounds::new(at, size(px(cells.len() as f32 * self.cell), px(self.cell))), color));
                };
                // The dark and the bright stripes lie on a ground of the third color, which takes half as many quads.
                runs(&tones, |tone| if tone == Tone::Inner { inner } else { Some(hi) }, &mut paint);
                runs(&tones, |tone| match tone {
                    Tone::Ink => Some(ink),
                    Tone::Pop => Some(pop),
                    Tone::Hi | Tone::Inner => None,
                }, &mut paint);
            }
        });
    }
}

/// How many cells cover `length`, with one more for a place between two pixels.
fn cells(length: Pixels, cell: f32) -> i32 {
    (f32::from(length) / cell).ceil() as i32 + 1
}

/// Calls `paint` with every stretch of cells that `color` gives the same color.
fn runs(tones: &[Option<Tone>], color: impl Fn(Tone) -> Option<Rgba>, paint: &mut impl FnMut(Range<usize>, Rgba)) {
    let mut start = 0;
    for stretch in tones.chunk_by(|a, b| a.and_then(&color) == b.and_then(&color)) {
        let end = start + stretch.len();
        if let Some(color) = stretch[0].and_then(&color) {
            paint(start..end, color);
        }
        start = end;
    }
}

/// The stripe of a strip's cell, `column` cells from its right end, or nothing where the card shows.
fn strip_tone(column: i32, row: i32, rows: i32, tick: i32) -> Option<Tone> {
    let step = (column as f32 + (row as f32 - (rows - 1) as f32 / 2.).abs() * 0.5).floor() as i32;
    Some(stripe(step + tick)).filter(|tone| *tone != Tone::Hi)
}

/// Paints the strip of `columns` cells at the right end of a card that was chosen `elapsed` ago. It stands still at no `now`.
pub fn paint_strip(bounds: Bounds<Pixels>, columns: i32, elapsed: f32, now: Option<f32>, palette: &Palette, window: &mut Window) {
    let shown = (ease((elapsed - STRIP_AT) / STRIP_GROWS_MS) * columns as f32).floor() as i32;
    if shown == 0 {
        return;
    }
    let tick = now.map_or(0, |now| ticks(now, STRIP_TICK_MS));
    let rows = (f32::from(bounds.size.height) / CARD_CELL).ceil() as i32;
    let [ink, pop] = [palette.ink, palette.pop].map(|color| rgba(color, 1.));
    window.paint_layer(bounds, |window| {
        for row in 0..rows {
            // From the left, as the runs go.
            let tones: Vec<_> = (0..shown).rev().map(|column| strip_tone(column, row, rows, tick)).collect();
            runs(&tones, |tone| Some(if tone == Tone::Pop { pop } else { ink }), &mut |cells: Range<usize>, color| {
                let at = point(bounds.right() - px((shown - cells.start as i32) as f32 * CARD_CELL), bounds.origin.y + px(row as f32 * CARD_CELL));
                window.paint_quad(gpui::fill(Bounds::new(at, size(px(cells.len() as f32 * CARD_CELL), px(CARD_CELL))), color));
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::onboarding::timeline::{BURST_MS, REPAINT_MS, STEP_COVER_MS, STEP_SWEEP_MS};

    #[test]
    fn one_bright_stripe_leads_dark_ones() {
        let tones: Vec<_> = (0..8).map(stripe).collect();
        assert_eq!(tones, [Tone::Pop, Tone::Pop, Tone::Hi, Tone::Hi, Tone::Ink, Tone::Ink, Tone::Hi, Tone::Hi]);
        assert_eq!(stripe(-1), stripe(PERIOD - 1));
        assert_eq!((0..PERIOD).filter(|step| stripe(*step) == Tone::Pop).count(), 2);
    }

    #[test]
    fn the_rings_cover_the_window_before_the_step_changes_and_leave_it_after() {
        let (width, height) = (1560_f32, 1040_f32);
        let all = |rings: Rings, wanted: fn(Option<Tone>) -> bool| (0..=104).all(|row| (0..=156).all(|column| wanted(rings.tone(column, row))));
        for origin in [[0., 0.], [780., 900.], [1560., 1040.]] {
            let sweep = |elapsed| Rings::sweep(origin, width.hypot(height), elapsed, 7000.);
            assert!(all(sweep(0.), |tone| tone.is_none()));
            assert!(all(sweep(STEP_COVER_MS), |tone| !matches!(tone, None | Some(Tone::Inner))), "{origin:?}");
            assert!(all(sweep(STEP_SWEEP_MS), |tone| tone == Some(Tone::Inner)), "{origin:?}");
            assert!(all(Rings::repaint(origin, width.hypot(height), REPAINT_MS, 7000.), |tone| tone == Some(Tone::Inner)));
        }
    }

    #[test]
    fn a_burst_fills_the_whole_card_from_any_point() {
        for origin in [[0., 0.], [356., 74.], [178., 37.]] {
            let burst = Rings::burst(origin, 356., BURST_MS, 7000.);
            assert!((0..=12).all(|row| (0..=59).all(|column| burst.tone(column, row) == Some(Tone::Inner))), "{origin:?}");
        }
    }

    #[test]
    fn runs_are_the_cells_of_one_color() {
        let (a, b) = (rgba([1.; 3], 1.), rgba([0.; 3], 1.));
        let tones = [None, Some(Tone::Hi), Some(Tone::Ink), Some(Tone::Pop), Some(Tone::Inner), None];
        let mut painted = Vec::new();
        runs(&tones, |tone| if tone == Tone::Inner { Some(b) } else { Some(a) }, &mut |cells: Range<usize>, color| painted.push((cells, color)));
        assert_eq!(painted, [(1..4, a), (4..5, b)]);
    }

    #[test]
    fn the_strip_is_the_same_above_and_below_its_middle() {
        for column in 0..12 {
            for row in 0..13 {
                assert_eq!(strip_tone(column, row, 13, 5), strip_tone(column, 12 - row, 13, 5));
            }
        }
    }
}
