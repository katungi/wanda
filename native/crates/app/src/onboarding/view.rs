//! What the onboarding draws in the workbench's window: the background, the welcome, the row of icons, and the frame
//! every step has around it.

use gpui::{AnyElement, BoxShadow, Context, Div, FontWeight, MouseButton, Render, SharedString, Stateful, TextRun, Window, canvas, div, point, prelude::*, px};

use super::palette::{IconVariant, rgba};
use super::rings::Rings;
use super::state::{PAGES, Step};
use super::surface::{backed, tinted};
use super::timeline::{BUTTON_AT, HEADLINE_AT, LogoFrame, RISE_MS, Rect, STAR_RINGS_AT, SUBTITLE_AT, lerp, sample_logo, sample_rise, smoothstep};
use super::{Kind, Onboarding, Touch, WINDOW_FADE_MS, logo};
use crate::nls::localize_args;

const UI_FONT: &str = ".SystemUIFont";
/// The headline's letter spacing in em.
const TRACKING: f32 = -0.045;

pub fn text(key: &str, text: &str) -> SharedString {
    localize_args(&format!("rscode/workbench/onboarding#{key}"), text, &[]).into()
}

/// The light that runs over the window when the star rings, from `center`.
pub fn star_ripple(elapsed: f32, center: [f32; 2]) -> [f32; 4] {
    let ring = ((elapsed - STAR_RINGS_AT) / 1800.).clamp(0., 1.);
    [center[0], center[1], ring * 900., 0.3 * (1. - ring) * (ring * 12.).min(1.)]
}

/// Where the welcome's elements rest in a window. The light on the desktop draws the logo at the same place.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WelcomeLayout {
    pub logo: Rect,
    pub headline_top: f32,
    pub headline_size: f32,
    pub subtitle_top: f32,
    pub subtitle_size: f32,
    pub button_top: f32,
}

impl WelcomeLayout {
    pub fn of(width: f32, height: f32) -> Self {
        let logo_height = (height * 0.12).min(94.);
        let headline_size = (width * 0.06).min(height * 0.09).clamp(34., 80.);
        let subtitle_size = (width * 0.02).clamp(15., 21.);
        let gap = height * 0.02;
        let total = logo_height + gap + headline_size * 1.1 + gap + subtitle_size * 1.5 + 2. * gap + 48.;
        let top = (height - total) / 2.;
        let headline_top = top + logo_height + gap;
        let subtitle_top = headline_top + headline_size * 1.1 + gap;
        let logo_width = logo_height * logo::LOGO_ASPECT;
        Self {
            logo: Rect { x: (width - logo_width) / 2., y: top, width: logo_width, height: logo_height },
            headline_top,
            headline_size,
            subtitle_top,
            subtitle_size,
            button_top: subtitle_top + subtitle_size * 1.5 + 2. * gap,
        }
    }
}

/// One line of large letters, set closer than the font does, and smaller when it would not fit in `available`.
pub fn headline(line: SharedString, size: f32, available: f32, color: gpui::Rgba, window: &Window) -> Div {
    let font = gpui::Font { weight: FontWeight::SEMIBOLD, ..gpui::font(UI_FONT) };
    let shape = |part: SharedString, size: f32| {
        let run = TextRun { len: part.len(), font: font.clone(), color: color.into(), background_color: None, underline: None, strikethrough: None };
        window.text_system().shape_line(part, px(size), &[run], None)
    };
    let letters = line.chars().count().saturating_sub(1) as f32;
    let natural = f32::from(shape(line.clone(), size).width) + letters * TRACKING * size;
    let size = if natural > available { size * available / natural } else { size };
    let whole = shape(line.clone(), size);
    let width = f32::from(whole.width) + letters * TRACKING * size;
    let height = px(size * 1.1);
    let glyphs: Vec<_> = line
        .char_indices()
        .enumerate()
        .filter(|(_, (_, letter))| !letter.is_whitespace())
        .map(|(count, (index, letter))| (whole.x_for_index(index) + px(count as f32 * TRACKING * size), shape(letter.to_string().into(), size)))
        .collect();
    div().flex_none().w(px(width.max(1.))).h(height).child(
        canvas(
            |_, _, _| (),
            move |bounds, (), window, cx| {
                for (x, glyph) in glyphs {
                    let _ = glyph.paint(point(bounds.origin.x + x, bounds.origin.y), height, gpui::TextAlign::Left, None, window, cx);
                }
            },
        )
        .size_full(),
    )
}

/// `element` at `offset` from its place.
fn risen(element: impl IntoElement, (opacity, offset): (f32, f32)) -> Div {
    div().flex_none().relative().top(px(offset)).opacity(opacity).child(element)
}

impl Onboarding {
    /// A control: a press or its key runs [`Onboarding::activate`] with `id`.
    pub(super) fn pressable(&mut self, id: impl Into<SharedString>, label: impl Into<SharedString>, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = id.into();
        self.controls.push(id.clone());
        let on = |touch: Touch, value: bool| {
            let id = id.clone();
            move |onboarding: &mut Self, cx: &mut Context<Self>| onboarding.send_touch(touch, &id, value, cx)
        };
        let (press, release, release_outside) = (on(Touch::Press, true), on(Touch::Press, false), on(Touch::Press, false));
        let (hovered, clicked, placed, places) = (id.clone(), id.clone(), id.clone(), self.places.clone());
        let ring = rgba(self.palette(self.clock.now()).text, 0.55);
        let focused = self.focused.as_ref() == Some(&id);
        div()
            .id(id)
            .role(gpui::Role::Button)
            .aria_label(label)
            .cursor_pointer()
            .on_hover(cx.listener(move |onboarding, hover: &bool, _, cx| onboarding.send_touch(Touch::Hover, &hovered, *hover, cx)))
            .on_mouse_down(MouseButton::Left, cx.listener(move |onboarding, _, _, cx| press(onboarding, cx)))
            .on_mouse_up(MouseButton::Left, cx.listener(move |onboarding, _, _, cx| release(onboarding, cx)))
            .on_mouse_up_out(MouseButton::Left, cx.listener(move |onboarding, _, _, cx| release_outside(onboarding, cx)))
            .on_click(cx.listener(move |onboarding, event: &gpui::ClickEvent, window, cx| {
                onboarding.pressed_at = event.mouse_position().map(|at| (clicked.clone(), at));
                onboarding.activate(&clicked, window, cx);
            }))
            .child(canvas(move |bounds, _, _| { places.borrow_mut().insert(placed, bounds); }, |_, _, _, _| ()).absolute().inset_0())
            .when(focused, |control| control.shadow(vec![BoxShadow { color: ring.into(), offset: point(px(0.), px(0.)), blur_radius: px(0.), spread_radius: px(2.), inset: false }]))
    }

    /// The one bright button of a step.
    pub(super) fn primary_button(&mut self, label: SharedString, cx: &mut Context<Self>) -> AnyElement {
        let now = self.clock.now();
        let palette = self.palette(now);
        let (hover, press) = (self.touch(Touch::Hover, "next").value(now), self.touch(Touch::Press, "next").value(now));
        let button = self
            .pressable("next", label.clone(), cx)
            .px(px(20.))
            .h(px(42.))
            .flex()
            .items_center()
            .rounded(px(4.))
            .bg(rgba(tinted(palette.hi, palette.text, 0.16 * hover * (1. - press)), 1.))
            .text_color(rgba(palette.ink, 1.))
            .text_size(px(15.))
            .font_weight(FontWeight::SEMIBOLD)
            .child(label);
        div().flex_none().h(px(48.)).flex().items_center().justify_center().child(backed(button, self.ground(now))).into_any_element()
    }

    /// A control of only words.
    pub(super) fn quiet_button(&mut self, id: impl Into<SharedString>, label: SharedString, cx: &mut Context<Self>) -> Stateful<Div> {
        let id = id.into();
        let now = self.clock.now();
        let hover = self.touch(Touch::Hover, &id).value(now);
        let color = rgba(self.palette(now).muted, lerp(0.62, 1., hover));
        self.pressable(id, label.clone(), cx).px(px(10.)).py(px(6.)).rounded(px(4.)).text_size(px(13.)).text_color(color).child(label)
    }

    /// What [`backed`] puts behind words on the bare background while rings run over that.
    fn ground(&self, now: f32) -> Option<gpui::Rgba> {
        self.repainting(now).map(|_| rgba(self.palette(now).base, 1.))
    }

    /// A step's headline and the line under it.
    pub(super) fn step_title(&self, title: SharedString, subtitle: SharedString, now: f32, window: &Window) -> Div {
        let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
        let palette = self.palette(now);
        let size = (width * 0.042).min(height * 0.06).clamp(28., 52.);
        div()
            .flex_none()
            .flex()
            .flex_col()
            .items_center()
            .child(backed(headline(title, size, width - 80., rgba(palette.text, 1.), window), self.ground(now)))
            .child(backed(div().max_w(px(560.)).text_center().text_size(px((size * 0.38).clamp(14., 18.))).line_height(px(26.)).text_color(rgba(palette.muted, 0.81)).child(subtitle), self.ground(now)).mt(px(height * 0.012)))
    }

    fn welcome(&mut self, now: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
        let layout = WelcomeLayout::of(width, height);
        let palette = self.palette(now);
        let launching = self.navigation.changed_at() == f32::NEG_INFINITY;
        let motion = |at: f32| match launching {
            true => {
                let (opacity, rest) = sample_rise(now, at, RISE_MS);
                (opacity, 20. * rest)
            }
            false => (1., 0.),
        };
        let frame = if launching { sample_logo(now) } else { LogoFrame::RESTING };
        let (headline_motion, subtitle_motion, button_motion) = (motion(HEADLINE_AT), motion(SUBTITLE_AT), motion(BUTTON_AT));
        let row = |top: f32| div().absolute().left_0().w_full().top(px(top)).flex().justify_center();
        let button = self.primary_button(text("getStarted", "Get started →"), cx);
        div()
            .size_full()
            .child(div().absolute().inset_0().child(
                canvas(|_, _, _| (), move |bounds, (), window, _| {
                    let place = Rect { x: layout.logo.x + f32::from(bounds.origin.x), y: layout.logo.y + f32::from(bounds.origin.y), ..layout.logo };
                    logo::paint_logo(place, height, &frame, &palette, window);
                })
                .size_full(),
            ))
            .child(row(layout.headline_top).child(risen(headline(text("hello", "Hello, I'm Wanda."), layout.headline_size, (width - 48.).min(740.), rgba(palette.text, 1.), window), headline_motion)))
            .child(row(layout.subtitle_top).child(risen(
                div().text_size(px(layout.subtitle_size)).line_height(px(layout.subtitle_size * 1.5)).text_color(rgba(palette.muted, 0.81)).child(text("makeItYours", "Let's make this editor yours.")),
                subtitle_motion,
            )))
            .child(row(layout.button_top).child(risen(button, button_motion)))
            .into_any_element()
    }

    fn icon_selection(&mut self, now: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
        let side = ((width - 160.) / 7.).min(height * 0.16).clamp(56., 116.);
        let palette = self.palette(now);
        let title = self.step_title(text("pickIcon", "Pick your icon."), text("dock", "Choose how Wanda looks in your Dock."), now, window);
        let icons: Vec<_> = IconVariant::ALL
            .into_iter()
            .enumerate()
            .map(|(index, icon)| {
                let id = SharedString::from(format!("icon-{index}"));
                let chosen = icon == self.icon;
                let (hover, press) = (self.touch(Touch::Hover, &id).value(now), self.touch(Touch::Press, &id).value(now));
                let size = side * (1. - 0.04 * press);
                let outline = rgba(palette.text, 1.);
                let label = rgba(palette.muted, if chosen { 1. } else { lerp(0.62, 1., hover) });
                let drawing = canvas(|_, _, _| (), move |bounds, (), window, cx| {
                    let [x, y] = [f32::from(bounds.center().x) - size / 2., f32::from(bounds.center().y) - size / 2.];
                    if chosen {
                        // Three pixels wide, and four from the icon.
                        let grown = 7.;
                        let ring = gpui::Bounds { origin: point(px(x - grown), px(y - grown)), size: gpui::size(px(size + 2. * grown), px(size + 2. * grown)) };
                        window.paint_quad(gpui::quad(ring, px(size * 0.23 + grown), gpui::transparent_black(), px(3.), outline, gpui::BorderStyle::Solid));
                    }
                    logo::paint_icon(Rect { x, y, width: size, height: size }, 0., icon, window, cx);
                });
                let name = div().text_size(px(13.)).text_color(label).font_weight(if chosen { FontWeight::SEMIBOLD } else { FontWeight::NORMAL }).child(icon.name());
                let ground = self.ground(now);
                self.pressable(id, icon.name(), cx)
                    .aria_selected(chosen)
                    .rounded(px(side * 0.25))
                    .flex()
                    .flex_col()
                    .items_center()
                    .child(drawing.size(px(side + 12.)))
                    .child(backed(name, ground).mt(px(12.)))
            })
            .collect();
        let button = self.primary_button(text("continue", "Continue →"), cx);
        page(height)
            .child(title)
            .child(div().flex_none().flex().gap(px((side * 0.22).max(12.))).children(icons))
            .child(button)
            .into_any_element()
    }

    /// The way back from `step`, which page it is, the way out and the sound.
    fn chrome(&mut self, step: Step, now: f32, cx: &mut Context<Self>) -> AnyElement {
        let palette = self.palette(now);
        let ground = self.ground(now);
        let arrives = if self.navigation.changed_at() == f32::NEG_INFINITY { sample_rise(now, BUTTON_AT + 250., RISE_MS).0 } else { 1. };
        let dots = PAGES.iter().map(|page| {
            let current = *page == step;
            div().w(px(if current { 24. } else { 8. })).h(px(8.)).bg(if current { rgba(palette.hi, 1.) } else { rgba(palette.text, 0.3) })
        });
        let dots = backed(div().flex().gap(px(6.)).children(dots), ground);
        let dots = div().absolute().bottom(px(32.)).left_0().w_full().flex().justify_center().child(dots);
        let back = step.previous().map(|_| div().absolute().left(px(22.)).bottom(px(22.)).child(backed(self.quiet_button("back", text("back", "← Back"), cx), ground)));
        let skip = div().absolute().right(px(22.)).bottom(px(22.)).child(backed(self.quiet_button("skip", text("skip", "Skip setup"), cx), ground));
        let muted = self.sound.is_muted();
        let label = if muted { text("unmute", "Turn sound on") } else { text("mute", "Turn sound off") };
        let hover = self.touch(Touch::Hover, "sound").value(now);
        let sound = self
            .pressable("sound", label, cx)
            .size(px(30.))
            .rounded(px(4.))
            .flex()
            .items_center()
            .justify_center()
            .child(self.glyph(if muted { "mute" } else { "unmute" }, 16., rgba(palette.muted, lerp(0.5, 1., hover))));
        let sound = div().absolute().right(px(22.)).top(px(18.)).child(backed(sound, ground));
        div().absolute().inset_0().opacity(arrives).child(dots).children(back).child(skip).child(sound).into_any_element()
    }
}

/// A step's column: the title, what the step is about, and its button.
pub fn page(height: f32) -> Div {
    div().size_full().pt(px(height * 0.04)).pb(px(64.)).flex().flex_col().items_center().justify_center().gap(px((height * 0.055).clamp(18., 52.)))
}

impl Render for Onboarding {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        #[cfg(target_os = "macos")]
        if let super::Intro::Overlay(overlay) = &self.intro {
            overlay.main_drew();
        }
        let now = self.follow_clock(window, cx);
        #[cfg(target_os = "macos")]
        self.show_window_buttons(now, window);
        self.controls.clear();
        self.has_strip = false;
        let palette = self.palette(now);
        let appears = self.appears_at.map_or(1., |at| smoothstep((now - at) / WINDOW_FADE_MS));
        let reveal = self.reveal(now);
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        let aurora = {
            let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
            let mut aurora = palette.aurora();
            aurora.center = [width / 2., height / 2.];
            aurora.half_size = [width / 2. + 3., height / 2. + 3.];
            aurora.opacity = appears;
            aurora.time = if self.reduces_motion { 20. } else { now / 1000. };
            if self.reduces_motion {
                aurora.motes = 0.;
            }
            aurora.ripple = star_ripple(now, aurora.center);
            aurora
        };
        let shown = self.navigation.shown(self.cover_ms(), now);
        let content = match shown {
            Step::Intro | Step::Welcome => Some(self.welcome(now, window, cx)),
            Step::IconSelection => Some(self.icon_selection(now, window, cx)),
            Step::SettingsImport => Some(self.settings_import(now, window, cx)),
            Step::AgentSelection => Some(self.agent_selection(now, window, cx)),
            Step::Appearance => Some(self.appearance_step(now, window, cx)),
            Step::EditorReveal | Step::Completed => None,
        };
        let revealing = shown == Step::EditorReveal || shown == Step::Completed;
        let chrome = (!revealing && self.request.kind == Kind::Full).then(|| self.chrome(shown, now, cx));
        let editor = revealing.then(|| self.revealed_editor(now, window, cx));
        let scrubber = self.scrubber_panel(now, cx);
        self.schedule_frame(now, window, cx);
        // The welcome keeps the light it was launched with; what the user chooses from is on a flat ground.
        let lit = matches!(shown, Step::Intro | Step::Welcome);
        let repaint = self.repainting(now).filter(|_| !lit);
        let repainting = repaint.map(|repaint| {
            let colors = self.icon.palette();
            canvas(|_, _, _| (), move |bounds, (), window, _| {
                let (center, far) = (bounds.center(), f32::from(bounds.size.width).hypot(bounds.size.height.into()));
                let origin = repaint.origin.unwrap_or([center.x.into(), center.y.into()]);
                Rings::repaint(origin, far, now - repaint.at, now).paint(bounds, Some(rgba(colors.base, 1.)), &colors, window);
            })
        });
        let sweep = self.is_sweeping(now).then(|| {
            let (from, elapsed) = (self.sweep_from, now - self.navigation.changed_at());
            canvas(|_, _, _| (), move |bounds, (), window, _| {
                let (center, far) = (bounds.center(), f32::from(bounds.size.width).hypot(bounds.size.height.into()));
                let origin = from.unwrap_or([center.x.into(), center.y.into()]);
                Rings::sweep(origin, far, elapsed, now).paint(bounds, None, &palette, window);
            })
        });
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        let light = canvas(|_, _, _| (), move |bounds, (), window, _| window.paint_aurora(bounds, aurora));
        #[cfg(not(any(target_os = "macos", target_os = "ios")))]
        let light = {
            // Without the shader the background is still.
            let shade = move |amount: f32| rgba(std::array::from_fn(|i| (palette.base[i] + palette.body[i] * amount).min(1.)), appears);
            canvas(|_, _, _| (), move |bounds, (), window, _| window.paint_quad(gpui::fill(bounds, gpui::linear_gradient(150., gpui::linear_color_stop(shade(0.1), 0.), gpui::linear_color_stop(shade(0.6), 1.)))))
        };
        div()
            .id("wanda-onboarding")
            .size_full()
            .relative()
            .overflow_hidden()
            .track_focus(&self.focus)
            .font_family(UI_FONT)
            .text_color(rgba(palette.text, 1.))
            .opacity(self.presence(now))
            .on_any_mouse_down(|_, _, cx| cx.stop_propagation())
            .occlude()
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .opacity(1. - reveal.background_gone)
                    .bg(rgba(repaint.map_or(palette, |repaint| repaint.from).base, 1.))
                    .children(lit.then(|| light.size_full()))
                    .children(repainting.map(|rings| rings.absolute().inset_0())),
            )
            // The window has no title bar while the onboarding covers it.
            .child(div().absolute().top_0().left_0().w_full().h(px(48.)).on_mouse_down(MouseButton::Left, |event, window, _| {
                if event.click_count == 2 { window.titlebar_double_click() } else { window.start_window_move() }
            }))
            .children(content.map(|content| div().absolute().inset_0().opacity(appears).child(content)))
            .children(chrome)
            .children(editor)
            .children(sweep.map(|rings| rings.absolute().inset_0()))
            .children(scrubber)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_welcome_fits_every_window() {
        for (width, height) in [(760., 560.), (1270., 677.), (1560., 1040.), (400., 270.)] {
            let layout = WelcomeLayout::of(width, height);
            assert!(layout.logo.y > 0., "{width}x{height}: {layout:?}");
            assert!(layout.button_top + 48. < height);
            assert!(layout.logo.y + layout.logo.height < layout.headline_top && layout.headline_top + layout.headline_size < layout.subtitle_top);
        }
    }
}
