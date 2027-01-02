//! What the user chooses from: a solid card, which rings fill from where it was pressed and whose end keeps moving while
//! it is chosen.

use gpui::{Context, Div, Pixels, Point, Rgba, SharedString, Stateful, canvas, div, prelude::*, px};

use super::palette::rgba;
use super::rings::{Rings, paint_strip};
use super::timeline::{BURST_MS, lerp};
use super::{Onboarding, Touch};

/// When the words on a card that is being filled turn dark, and those on one that is being emptied light again.
const INKED_AT: f32 = 110.;
const EMPTIED_AT: f32 = 330.;

/// Whether a card is chosen, since when the user saw it change, and the point in it that the rings start from.
#[derive(Clone, Copy, Debug)]
pub struct Choice {
    on: bool,
    at: f32,
    origin: [f32; 2],
}

impl Choice {
    fn resting(on: bool) -> Self {
        Self { on, at: f32::NEG_INFINITY, origin: [0.; 2] }
    }

    pub fn is_moving(&self, now: f32) -> bool {
        now - self.at < BURST_MS
    }

    /// Whether the card's words are on the chosen color.
    fn is_inked(&self, now: f32) -> bool {
        let age = now - self.at;
        if self.on { age > INKED_AT } else { age < EMPTIED_AT }
    }
}

/// The colors for what lies on a card.
#[derive(Clone, Copy)]
pub struct Face {
    pub text: [f32; 3],
    /// For [`backed`].
    pub ground: Rgba,
}

/// `element` on a box of `ground`, which keeps it readable while stripes run behind it.
pub fn backed(element: impl IntoElement, ground: impl Into<Option<Rgba>>) -> Div {
    div().relative().children(ground.into().map(|ground| div().absolute().inset(px(-6.)).bg(ground))).child(element)
}

/// `color` with a little of `of`.
pub fn tinted(color: [f32; 3], of: [f32; 3], amount: f32) -> [f32; 3] {
    std::array::from_fn(|i| lerp(color[i], of[i], amount))
}

impl Onboarding {
    /// A card, and the colors for what its caller puts on it. `strip` is how many cells at its right end keep moving
    /// while it is chosen.
    pub(super) fn card(&mut self, id: SharedString, label: SharedString, chosen: bool, strip: i32, now: f32, cx: &mut Context<Self>) -> (Stateful<Div>, Face) {
        let choice = self.choice(&id, chosen, now);
        let palette = self.palette(now);
        let light = 0.08 * self.touch(Touch::Hover, &id).value(now) * (1. - self.touch(Touch::Press, &id).value(now));
        let [card, hi] = [palette.card, palette.hi].map(|color| rgba(tinted(color, palette.text, light), 1.));
        let (before, after) = if chosen { (card, hi) } else { (hi, card) };
        let (moving, still, strip) = (choice.is_moving(now), self.reduces_motion, if chosen { strip } else { 0 });
        self.has_strip |= strip > 0;
        let drawing = canvas(|_, _, _| (), move |bounds, (), window, _| {
            let age = now - choice.at;
            if moving {
                Rings::burst(choice.origin, bounds.size.width.into(), age, now).paint(bounds, Some(after), &palette, window);
            }
            if strip > 0 {
                paint_strip(bounds, strip, age, (!still).then_some(now), &palette, window);
            }
        });
        let face = if choice.is_inked(now) { Face { text: palette.ink, ground: hi } } else { Face { text: palette.text, ground: card } };
        let surface = self
            .pressable(id, label, cx)
            .aria_selected(chosen)
            .rounded(px(4.))
            .overflow_hidden()
            .bg(if moving { before } else { after })
            .text_color(rgba(face.text, 1.))
            .child(drawing.absolute().inset_0());
        (surface, face)
    }

    /// What is known of the card `id`, which changes under the rings when the user sees it change.
    fn choice(&mut self, id: &SharedString, chosen: bool, now: f32) -> Choice {
        let known = self.choices.get(id).copied();
        if let Some(known) = known.filter(|known| known.on == chosen) {
            return known;
        }
        let place = self.places.borrow().get(id).copied();
        let choice = match place.filter(|_| known.is_some() && !self.reduces_motion) {
            Some(place) => {
                let pressed = self.pressed_at.take_if(|pressed| pressed.0 == *id).map(|(_, at)| at);
                let origin: Point<Pixels> = pressed.unwrap_or(place.center()) - place.origin;
                Choice { on: chosen, at: now, origin: [origin.x.into(), origin.y.into()] }
            }
            None => Choice::resting(chosen),
        };
        self.choices.insert(id.clone(), choice);
        choice
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_resting_card_is_what_it_is() {
        for on in [false, true] {
            let choice = Choice::resting(on);
            assert!(!choice.is_moving(0.));
            assert_eq!(choice.is_inked(0.), on);
        }
    }

    #[test]
    fn words_follow_the_rings_over_a_card() {
        let filling = Choice { on: true, at: 0., origin: [0.; 2] };
        assert!(!filling.is_inked(INKED_AT) && filling.is_inked(INKED_AT + 1.));
        let emptying = Choice { on: false, ..filling };
        assert!(emptying.is_inked(EMPTIED_AT - 1.) && !emptying.is_inked(EMPTIED_AT));
        assert!(filling.is_moving(BURST_MS - 1.) && !filling.is_moving(BURST_MS));
    }
}
