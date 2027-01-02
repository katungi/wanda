//! A panel for tuning the launch: pause it, drag through it, change its light and run it again. F2 opens it in a
//! debug build, or in any build with `WANDA_ONBOARDING_SCRUBBER` set.

use std::cell::Cell;
use std::rc::Rc;

use gpui::{AnyElement, Bounds, Context, MouseButton, Pixels, SharedString, Window, canvas, div, prelude::*, px};

use super::Onboarding;
use super::palette::rgba;
use super::timeline::{INTRO_END, IntroConfig, lerp};

pub struct Scrubber {
    open: bool,
    dims: bool,
    glows: bool,
}

/// The parameters with a slider: name, least and most.
const PARAMETERS: [(&str, f32, f32); 4] = [("softness", 4., 70.), ("brightness", 0., 3.), ("dim", 0., 1.), ("duration", 1500., 9000.)];

fn parameter<'a>(config: &'a mut IntroConfig, name: &str) -> &'a mut f32 {
    match name {
        "softness" => &mut config.glow_softness,
        "brightness" => &mut config.glow_brightness,
        "dim" => &mut config.maximum_dim_opacity,
        _ => &mut config.duration_ms,
    }
}

impl Scrubber {
    pub fn new() -> Self {
        Self { open: false, dims: true, glows: true }
    }

    pub fn is_open(&self) -> bool {
        self.open
    }

    pub fn is_available() -> bool {
        cfg!(debug_assertions) || std::env::var_os("WANDA_ONBOARDING_SCRUBBER").is_some()
    }

    pub fn toggle(&mut self) {
        self.open = !self.open;
    }

    /// The launch's parameters with what is switched off.
    pub fn applied(&self, config: IntroConfig) -> IntroConfig {
        IntroConfig {
            maximum_dim_opacity: if self.dims { config.maximum_dim_opacity } else { 0. },
            settled_dim_opacity: if self.dims { config.settled_dim_opacity } else { 0. },
            glow_brightness: if self.glows { config.glow_brightness } else { 0. },
            ..config
        }
    }
}

impl Onboarding {
    fn set_scrubbed(&mut self, name: &str, share: f32, cx: &mut Context<Self>) {
        if name == "time" {
            self.clock.pause();
            self.clock.seek(share * INTRO_END);
        } else if let Some((_, least, most)) = PARAMETERS.iter().find(|(other, ..)| *other == name) {
            *parameter(&mut self.config, name) = lerp(*least, *most, share);
        }
        cx.notify();
    }

    fn slider(&self, name: &'static str, share: f32, value: String, cx: &mut Context<Self>) -> AnyElement {
        let place: Rc<Cell<Bounds<Pixels>>> = Rc::default();
        let share_at = |place: Rc<Cell<Bounds<Pixels>>>| move |x: Pixels| ((x - place.get().origin.x) / place.get().size.width.max(px(1.))).clamp(0., 1.);
        let (pressed, dragged) = (share_at(place.clone()), share_at(place.clone()));
        let bar = div()
            .id(SharedString::from(format!("scrub-{name}")))
            .relative()
            .w(px(220.))
            .h(px(16.))
            .cursor_pointer()
            .child(div().absolute().top(px(6.)).w_full().h(px(4.)).rounded(px(2.)).bg(rgba([1.; 3], 0.2)))
            .child(div().absolute().top(px(6.)).w(gpui::relative(share.clamp(0., 1.))).h(px(4.)).rounded(px(2.)).bg(rgba([1.; 3], 0.9)))
            .child(canvas(move |bounds, _, _| place.set(bounds), |_, _, _, _| ()).absolute().inset_0())
            .on_mouse_down(MouseButton::Left, cx.listener(move |onboarding, event: &gpui::MouseDownEvent, _, cx| onboarding.set_scrubbed(name, pressed(event.position.x), cx)))
            .on_mouse_move(cx.listener(move |onboarding, event: &gpui::MouseMoveEvent, _, cx| {
                if event.pressed_button == Some(MouseButton::Left) {
                    onboarding.set_scrubbed(name, dragged(event.position.x), cx);
                }
            }));
        div().flex().items_center().gap(px(10.)).child(div().w(px(70.)).child(name)).child(bar).child(div().w(px(54.)).text_right().child(value)).into_any_element()
    }

    fn scrub_button(&self, id: &'static str, label: &'static str, cx: &mut Context<Self>, run: impl Fn(&mut Self, &mut Window, &mut Context<Self>) + 'static) -> AnyElement {
        let press = cx.listener(move |onboarding, _: &gpui::ClickEvent, window, cx| {
            run(onboarding, window, cx);
            cx.notify();
        });
        div().id(id).px(px(8.)).py(px(3.)).rounded(px(6.)).bg(rgba([1.; 3], 0.14)).cursor_pointer().child(label).on_click(press).into_any_element()
    }

    /// Runs the launch again with the parameters as they are, in the colors of the chosen icon.
    fn relaunch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let config = self.scrubber.applied(self.config);
        self.navigation = super::state::Navigation::new();
        self.leaves_at = None;
        self.appears_at = None;
        self.repaint = None;
        self.star_rang = false;
        self.choices.clear();
        self.clock.pause();
        self.clock.seek(0.);
        self.start_with(config, window, cx);
    }

    pub(super) fn scrubber_panel(&mut self, now: f32, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.scrubber.open {
            return None;
        }
        let mut rows = vec![self.slider("time", now / INTRO_END, format!("{now:.0} ms"), cx)];
        for (name, least, most) in PARAMETERS {
            let value = *parameter(&mut self.config, name);
            rows.push(self.slider(name, (value - least) / (most - least), format!("{value:.2}"), cx));
        }
        let running = self.clock.is_running();
        let buttons = [
            self.scrub_button("scrub-run", if running { "Pause" } else { "Resume" }, cx, |onboarding, _, _| if onboarding.clock.is_running() { onboarding.clock.pause() } else { onboarding.clock.start() }),
            self.scrub_button("scrub-again", "Replay", cx, |onboarding, window, cx| onboarding.relaunch(window, cx)),
            self.scrub_button("scrub-slow", if self.clock.speed() < 1. { "Full speed" } else { "Slow motion" }, cx, |onboarding, _, _| {
                let speed = if onboarding.clock.speed() < 1. { 1. } else { super::SLOW_MOTION };
                onboarding.clock.set_speed(speed);
            }),
            self.scrub_button("scrub-dim", if self.scrubber.dims { "Dim on" } else { "Dim off" }, cx, |onboarding, _, _| onboarding.scrubber.dims = !onboarding.scrubber.dims),
            self.scrub_button("scrub-glow", if self.scrubber.glows { "Glow on" } else { "Glow off" }, cx, |onboarding, _, _| onboarding.scrubber.glows = !onboarding.scrubber.glows),
        ];
        let panel = div()
            .absolute()
            .left(px(20.))
            .top(px(56.))
            .p(px(14.))
            .rounded(px(12.))
            .occlude()
            .bg(rgba([0.02, 0.05, 0.06], 0.86))
            .text_color(rgba([1.; 3], 0.9))
            .text_size(px(12.))
            .flex()
            .flex_col()
            .gap(px(8.))
            .children(rows)
            .child(div().flex().gap(px(6.)).children(buttons));
        Some(panel.into_any_element())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_switched_off_is_not_in_the_launch() {
        let mut scrubber = Scrubber::new();
        assert_eq!(scrubber.applied(IntroConfig::default()), IntroConfig::default());
        (scrubber.dims, scrubber.glows) = (false, false);
        let config = scrubber.applied(IntroConfig::default());
        assert_eq!((config.maximum_dim_opacity, config.settled_dim_opacity, config.glow_brightness), (0., 0., 0.));
    }

    #[test]
    fn every_slider_starts_within_its_range() {
        let mut config = IntroConfig::default();
        for (name, least, most) in PARAMETERS {
            assert!((least..=most).contains(parameter(&mut config, name)), "{name}");
        }
    }
}
