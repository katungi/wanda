//! The light on the desktop: a transparent, click-through-when-done window over the active display that dims it, shows
//! the glow, lets it become the workbench's window and is gone a moment later.
//!
//! The real window is never moved or resized: it waits out of sight, comes to the front beneath the light once the
//! light has its shape, draws the same picture from the same clock, and is uncovered in a single frame.

use std::cell::Cell;
use std::rc::Rc;
use std::time::{Duration, Instant};

use anyhow::Context as _;
use gpui::{App, Bounds, Context, DisplayId, FocusHandle, Render, WeakEntity, Window, WindowBackgroundAppearance, WindowBounds, WindowKind, WindowOptions, canvas, div, point, prelude::*, px, size};
use objc2::MainThreadMarker;
use objc2::rc::Retained;
use objc2_app_kit::{NSApplication, NSScreen, NSWindow, NSWindowAnimationBehavior, NSWindowButton, NSWindowStyleMask};
use objc2_foundation::{NSNumber, NSRect, ns_string};

use super::clock::Clock;
use super::palette::Palette;
use super::timeline::{HEADLINE_AT, IntroConfig, Rect, UNDIM_MS, Viewport, sample_intro, sample_logo, smoothstep, window_rect};
use super::{Onboarding, logo, view};
use crate::dialog::app_kit_window;

/// How long the light waits for the app to become the active one.
const ACTIVATION_PATIENCE: Duration = Duration::from_millis(3000);
/// The frames the real window draws before the light uncovers it, and how long it has for them.
const FRAMES_BEFORE_HANDOFF: u32 = 3;
const HANDOFF_PATIENCE_MS: f32 = 600.;
const SHADOW_FADE_MS: f32 = 200.;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Handoff {
    /// The real window is out of sight.
    Waiting,
    /// It is beneath the light since then, drawing its first frames.
    Beneath { at: f32 },
    /// The light stopped covering it then; what is left is the dimming on its way out.
    Uncovered { at: f32 },
}

/// What the real window has to do after a frame of the light.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Action {
    None,
    OrderBeneath,
    Uncover,
    Close,
}

impl Handoff {
    fn next(self, elapsed: f32, main_frames: u32, config: &IntroConfig) -> (Handoff, Action) {
        match self {
            Handoff::Waiting if elapsed >= config.duration_ms => (Handoff::Beneath { at: elapsed }, Action::OrderBeneath),
            Handoff::Beneath { at } if main_frames >= FRAMES_BEFORE_HANDOFF || elapsed - at >= HANDOFF_PATIENCE_MS => (Handoff::Uncovered { at: elapsed }, Action::Uncover),
            Handoff::Uncovered { at } if elapsed >= (at + SHADOW_FADE_MS).max(config.duration_ms + UNDIM_MS) => (self, Action::Close),
            _ => (self, Action::None),
        }
    }
}

/// The light's window as the onboarding holds it.
pub struct Overlay {
    window: Option<gpui::WindowHandle<Light>>,
    stage: Rc<Stage>,
    opened: Instant,
    was_active: bool,
}

struct Stage {
    clock: Rc<Clock>,
    config: IntroConfig,
    viewport: Viewport,
    palette: Palette,
    handoff: Cell<Handoff>,
    main_frames: Cell<u32>,
    screen: NSRect,
}

/// The display the user is on: the one with the window that has the keyboard, or the one with the menu bar.
pub fn active_display(cx: &App) -> Option<Rc<dyn gpui::PlatformDisplay>> {
    let screen = NSScreen::mainScreen(MainThreadMarker::new()?)?;
    let number = screen.deviceDescription().objectForKey(ns_string!("NSScreenNumber"))?.downcast::<NSNumber>().ok()?;
    cx.find_display(DisplayId::new(u64::from(number.unsignedIntValue())))
}

/// Where a new window forms on `display`, in its coordinates.
pub fn window_bounds(display: &dyn gpui::PlatformDisplay) -> Bounds<gpui::Pixels> {
    let usable = display.visible_bounds();
    let usable = Rect { x: usable.origin.x.into(), y: usable.origin.y.into(), width: usable.size.width.into(), height: usable.size.height.into() };
    let rect = window_rect(usable, &IntroConfig::default());
    Bounds { origin: point(px(rect.x), px(rect.y)), size: size(px(rect.width), px(rect.height)) }
}

fn is_app_active() -> bool {
    MainThreadMarker::new().is_some_and(|mtm| NSApplication::sharedApplication(mtm).isActive())
}

impl Overlay {
    /// Hides `window` and puts the light in front of its display; it opens once this update is over.
    pub fn open(owner: WeakEntity<Onboarding>, clock: Rc<Clock>, mut config: IntroConfig, palette: Palette, window: &mut Window, cx: &mut Context<Onboarding>) -> anyhow::Result<Overlay> {
        let main = app_kit_window(window).context("the window has no NSWindow")?;
        let screen = main.screen().or_else(|| NSScreen::mainScreen(MainThreadMarker::new()?)).context("there is no screen")?.frame();
        let frame = main.frame();
        let place = Rect {
            x: (frame.origin.x - screen.origin.x) as f32,
            y: (screen.origin.y + screen.size.height - frame.origin.y - frame.size.height) as f32,
            width: frame.size.width as f32,
            height: frame.size.height as f32,
        };
        if !crate::workbench::is_tahoe_or_newer() {
            config.target_corner_radius = 10.;
        }
        let viewport = Viewport { width: screen.size.width as f32, height: screen.size.height as f32, window: place };
        let stage = Rc::new(Stage { clock, config, viewport, palette, handoff: Cell::new(Handoff::Waiting), main_frames: Cell::new(0), screen });
        main.orderOut(None);
        let display = NSScreen::screens(MainThreadMarker::new().context("not on the main thread")?)
            .iter()
            .find(|other| other.frame() == screen)
            .and_then(|other| other.deviceDescription().objectForKey(ns_string!("NSScreenNumber")))
            .and_then(|number| number.downcast::<NSNumber>().ok())
            .map(|number| DisplayId::new(u64::from(number.unsignedIntValue())));
        let light = stage.clone();
        let main_window = window.window_handle();
        cx.defer(move |cx| {
            let opened = open_light(owner.clone(), light, main_window, display, cx);
            let _ = main_window.update(cx, |_, window, cx| {
                owner.update(cx, |onboarding, cx| match (opened, &mut onboarding.intro) {
                    (Ok(light), super::Intro::Overlay(overlay)) => overlay.window = Some(light),
                    (Ok(light), super::Intro::Window) => {
                        let _ = light.update(cx, |_, window, _| window.remove_window());
                    }
                    (Err(error), _) => {
                        eprintln!("[onboarding] opening the light's window: {error:#}");
                        onboarding.start_in_window(window, cx);
                    }
                })
            });
        });
        Ok(Overlay { window: None, stage, opened: Instant::now(), was_active: false })
    }

    /// Takes the light away at once and shows the real window as any other.
    pub fn close(self, window: &mut Window, cx: &mut App) {
        dress(window, true);
        if let Some(light) = self.window {
            let _ = light.update(cx, |_, window, _| {
                if let Some(ns_window) = app_kit_window(window) {
                    ns_window.setIgnoresMouseEvents(true);
                    ns_window.orderOut(None);
                }
            });
            cx.defer(move |cx| {
                let _ = light.update(cx, |_, window, _| window.remove_window());
            });
        }
        if is_app_active() {
            window.activate_window();
        } else if let Some(ns_window) = app_kit_window(window) {
            ns_window.orderFrontRegardless();
        }
    }

    /// Counts a frame of the real window.
    pub fn main_drew(&self) {
        self.stage.main_frames.set(self.stage.main_frames.get() + 1);
    }
}

/// The real window's own shadow, which the light draws until the handoff.
fn dress(window: &Window, shadow: bool) {
    if let Some(ns_window) = app_kit_window(window) {
        ns_window.setHasShadow(shadow);
    }
}

/// Shows the window's close, minimize and zoom buttons with `opacity`.
pub fn fade_window_buttons(window: &Window, opacity: f32) {
    let Some(ns_window) = app_kit_window(window) else { return };
    for button in [NSWindowButton::CloseButton, NSWindowButton::MiniaturizeButton, NSWindowButton::ZoomButton] {
        if let Some(button) = ns_window.standardWindowButton(button)
            && button.alphaValue() != f64::from(opacity)
        {
            button.setAlphaValue(f64::from(opacity));
        }
    }
}

fn open_light(owner: WeakEntity<Onboarding>, stage: Rc<Stage>, main: gpui::AnyWindowHandle, display_id: Option<DisplayId>, cx: &mut App) -> anyhow::Result<gpui::WindowHandle<Light>> {
    let bounds = Bounds { origin: point(px(0.), px(0.)), size: size(px(stage.viewport.width), px(stage.viewport.height)) };
    let options = WindowOptions {
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        display_id,
        titlebar: None,
        kind: WindowKind::PopUp,
        window_background: WindowBackgroundAppearance::Transparent,
        is_movable: false,
        is_resizable: false,
        is_minimizable: false,
        // Shown once it has lost its frame.
        show: false,
        focus: false,
        ..WindowOptions::default()
    };
    let frame = stage.screen;
    let light = cx.open_window_sync(options, |_, cx| cx.new(|cx| Light { owner, stage, main, focus: cx.focus_handle() }))?;
    light.update(cx, |light, window, cx| {
        let ns_window: Retained<NSWindow> = app_kit_window(window).context("the light has no NSWindow")?;
        ns_window.setStyleMask(NSWindowStyleMask::Borderless | NSWindowStyleMask::NonactivatingPanel);
        ns_window.setHasShadow(false);
        ns_window.setAnimationBehavior(NSWindowAnimationBehavior::None);
        ns_window.setHidesOnDeactivate(false);
        // Nothing shows yet, so nothing is in the way of a click either.
        ns_window.setIgnoresMouseEvents(true);
        ns_window.setFrame_display(frame, true);
        ns_window.orderFrontRegardless();
        window.focus(&light.focus, cx);
        anyhow::Ok(())
    })??;
    Ok(light)
}

pub struct Light {
    owner: WeakEntity<Onboarding>,
    stage: Rc<Stage>,
    main: gpui::AnyWindowHandle,
    focus: FocusHandle,
}

impl Render for Light {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let elapsed = self.stage.clock.tick();
        window.request_animation_frame();
        let (owner, main) = (self.owner.clone(), self.main);
        // The rest of the frame's work is the other window's.
        cx.defer(move |cx| {
            let alive = main.update(cx, |_, window, cx| owner.update(cx, |onboarding, cx| onboarding.drive(window, cx)).is_ok());
            if !alive.unwrap_or(false) {
                eprintln!("[onboarding] the window of the launch is gone");
                for light in cx.windows().into_iter().filter_map(|window| window.downcast::<Light>()) {
                    let _ = light.update(cx, |_, window, _| window.remove_window());
                }
            }
        });
        let stage = self.stage.clone();
        div()
            .size_full()
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|light, event: &gpui::KeyDownEvent, _, cx| {
                if matches!(event.keystroke.key.as_str(), "escape" | "enter" | "space") {
                    let (owner, main) = (light.owner.clone(), light.main);
                    cx.defer(move |cx| {
                        let _ = main.update(cx, |_, window, cx| owner.update(cx, |onboarding, cx| onboarding.settle(window, cx)));
                    });
                }
            }))
            .child(canvas(|_, _, _| (), move |bounds, (), window, _| stage.paint(elapsed, bounds, window)).size_full())
    }
}

impl Stage {
    fn paint(&self, elapsed: f32, bounds: Bounds<gpui::Pixels>, window: &mut Window) {
        if !self.clock.is_running() {
            return;
        }
        let frame = sample_intro(elapsed, &self.viewport, &self.config);
        let mut aurora = gpui::Aurora {
            center: frame.center,
            half_size: frame.half_size,
            corner_radius: frame.corner_radius,
            softness: frame.softness,
            brightness: frame.brightness,
            opacity: frame.opacity,
            rotation: frame.rotation,
            morph: frame.morph,
            shadow: frame.shadow,
            dim: frame.dim,
            time: elapsed / 1000.,
            ripple: view::star_ripple(elapsed, frame.center),
            ..self.palette.aurora()
        };
        aurora.base[3] = frame.background;
        let uncovered = match self.handoff.get() {
            Handoff::Uncovered { at } => Some(at),
            _ => None,
        };
        if let Some(at) = uncovered {
            // The real window shows through the hole; only what is around it stays for a moment.
            aurora.opacity = 0.;
            aurora.dim_color[3] = 1.;
            aurora.shadow *= 1. - smoothstep((elapsed - at) / SHADOW_FADE_MS);
        }
        window.paint_aurora(bounds, aurora);
        if uncovered.is_none() {
            let place = self.viewport.window;
            let layout = view::WelcomeLayout::of(place.width, place.height);
            let logo = Rect { x: place.x + layout.logo.x, y: place.y + layout.logo.y, ..layout.logo };
            logo::paint_logo(logo, place.height, &sample_logo(elapsed), &self.palette, window);
        }
    }
}

impl Onboarding {
    /// The real window's part of a frame of the light.
    fn drive(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let super::Intro::Overlay(overlay) = &mut self.intro else { return };
        let Some(light) = overlay.window else { return };
        let stage = overlay.stage.clone();
        let active = is_app_active();
        overlay.was_active |= active;
        if !stage.clock.is_running() {
            if active {
                stage.clock.start();
                if stage.clock.speed() == 1. {
                    self.sound.play(super::Cue::Score);
                }
                let _ = light.update(cx, |_, window, _| {
                    if let Some(ns_window) = app_kit_window(window) {
                        ns_window.setIgnoresMouseEvents(false);
                        ns_window.makeKeyWindow();
                    }
                });
            } else if overlay.opened.elapsed() >= ACTIVATION_PATIENCE {
                // The user went on with something else: no light over that, just the window when they come back.
                self.settle(window, cx);
            }
            return;
        }
        // Over another app, or on a display that changed under it, the light has no business.
        let moved = NSScreen::screens(MainThreadMarker::new().expect("frames draw on the main thread")).iter().all(|screen| screen.frame() != stage.screen);
        if (overlay.was_active && !active) || moved {
            return self.settle(window, cx);
        }
        self.sound.tick();
        let (handoff, action) = stage.handoff.get().next(stage.clock.now(), stage.main_frames.get(), &stage.config);
        stage.handoff.set(handoff);
        match action {
            Action::None => {}
            Action::OrderBeneath => {
                dress(window, false);
                fade_window_buttons(window, 0.);
                stage.main_frames.set(0);
                if let Some(ns_window) = app_kit_window(window) {
                    ns_window.setAnimationBehavior(NSWindowAnimationBehavior::None);
                    ns_window.orderFrontRegardless();
                }
                cx.notify();
            }
            Action::Uncover => {
                let _ = light.update(cx, |_, window, _| {
                    if let Some(ns_window) = app_kit_window(window) {
                        ns_window.setIgnoresMouseEvents(true);
                    }
                });
                dress(window, true);
                window.activate_window();
                window.focus(&self.focus, cx);
                cx.notify();
            }
            Action::Close => {
                if let super::Intro::Overlay(overlay) = std::mem::replace(&mut self.intro, super::Intro::Window) {
                    overlay.close(window, cx);
                }
                cx.notify();
            }
        }
    }

    /// Opacity of the window's buttons, which arrive with the first words.
    pub(super) fn show_window_buttons(&self, now: f32, window: &Window) {
        let opacity = if self.leaves_at.is_some() { 1. } else { smoothstep((now - HEADLINE_AT) / 500.) };
        fade_window_buttons(window, opacity);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_light_hands_over_after_the_window_drew() {
        let config = IntroConfig::default();
        let end = config.duration_ms;
        assert_eq!(Handoff::Waiting.next(end - 1., 9, &config), (Handoff::Waiting, Action::None));
        let (beneath, action) = Handoff::Waiting.next(end, 0, &config);
        assert_eq!(action, Action::OrderBeneath);
        assert_eq!(beneath.next(end + 20., 2, &config), (beneath, Action::None));
        let (uncovered, action) = beneath.next(end + 40., 3, &config);
        assert_eq!(action, Action::Uncover);
        assert_eq!(uncovered.next(end + 100., 9, &config).1, Action::None, "the desktop is still dimmed");
        assert_eq!(uncovered.next(end + UNDIM_MS, 9, &config).1, Action::Close);
    }

    #[test]
    fn a_window_that_never_draws_does_not_keep_the_light() {
        let config = IntroConfig::default();
        let beneath = Handoff::Beneath { at: config.duration_ms };
        assert_eq!(beneath.next(config.duration_ms + HANDOFF_PATIENCE_MS, 0, &config).1, Action::Uncover);
        let uncovered = Handoff::Uncovered { at: config.duration_ms + HANDOFF_PATIENCE_MS };
        assert_eq!(uncovered.next(config.duration_ms + HANDOFF_PATIENCE_MS + SHADOW_FADE_MS, 0, &config).1, Action::Close);
    }

    #[test]
    fn the_desktop_is_bright_when_the_light_closes() {
        let config = IntroConfig::default();
        let viewport = Viewport { width: 1512., height: 982., window: Rect { x: 100., y: 100., width: 1200., height: 700. } };
        assert_eq!(sample_intro(config.duration_ms + UNDIM_MS, &viewport, &config).dim, 0.);
    }
}
