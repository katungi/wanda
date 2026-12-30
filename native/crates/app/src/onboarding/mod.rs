//! The first launch: a light appears on the dimmed desktop, becomes the window and fills it, and the steps in it make
//! the editor the user's own before the window turns into the workbench.
//!
//! - [`timeline`] is the launch as a function of time, [`state`] which step shows and how steps change.
//! - [`overlay`] is the transparent window over the display that shows the light until the real window takes over.
//! - [`Onboarding`] is the view in the workbench's window; `workbench/onboarding.rs` starts, covers and ends it.

mod agents;
mod appearance;
mod clock;
mod import;
mod logo;
#[cfg(target_os = "macos")]
mod overlay;
mod palette;
#[cfg(target_os = "macos")]
pub use overlay::{active_display, window_bounds};
mod scrubber;
mod sound;
mod state;
pub mod timeline;
mod view;

use std::collections::HashMap;
use std::path::PathBuf;
use std::rc::Rc;
use std::time::Duration;

use gpui::{Context, FocusHandle, SharedString, Task, WeakEntity, Window};

use crate::workbench::Workbench;
use clock::Clock;
use palette::{IconVariant, Palette};
use sound::{Cue, Sound};
use state::{Direction, Motion, Navigation, Step};
use timeline::{BUTTON_HOVER_MS, BUTTON_PRESS_MS, INTRO_END, IntroConfig, LOGO_AT, PALETTE_MS, STEP_ENTER_MS, STEP_EXIT_MS, progress, smoothstep};

pub use agents::RUN as RUN_AGENT;

/// Set in the application storage once the user went through the onboarding or skipped it.
pub const COMPLETED_KEY: &str = "wanda.onboarding.completed";
const MUTED_KEY: &str = "wanda.onboarding.muted";

/// `--onboarding-slow-motion`.
pub const SLOW_MOTION: f32 = 0.25;
/// Where the launch starts when there is no light on the desktop to become the window.
const WINDOW_INTRO_AT: f32 = LOGO_AT - 50.;
const WINDOW_FADE_MS: f32 = 420.;
/// How long the last words of a replayed launch stay before the workbench comes back.
const INTRO_ONLY_REST_MS: f32 = 1100.;
const INTRO_ONLY_FADE_MS: f32 = 500.;
/// The rebuilt workbench under the grown editor gets its frames before the editor leaves.
const REVEAL_REST_MS: f32 = 120.;
const REVEAL_FADE_MS: f32 = 280.;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Kind {
    /// Every step.
    Full,
    /// The launch, and then back to the workbench.
    IntroOnly,
}

/// What a launch was asked to show.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Request {
    pub kind: Kind,
    pub speed: f32,
}

impl Request {
    /// The onboarding a start of the app shows: what its flags ask for, or every step on the first run of an app that
    /// opens windows as usual (`ordinary`).
    pub fn at_launch(flag: impl Fn(&str) -> bool, ordinary: bool, completed: bool) -> Option<Request> {
        let slow = flag("onboarding-slow-motion");
        let speed = if slow { SLOW_MOTION } else { 1. };
        let kind = match () {
            _ if flag("onboarding-intro") => Kind::IntroOnly,
            _ if flag("onboarding") || slow => Kind::Full,
            _ if ordinary && !completed && !flag("skip-welcome") => Kind::Full,
            _ => return None,
        };
        Some(Request { kind, speed })
    }
}

/// Who draws the launch.
enum Intro {
    /// The light on the desktop, in a window of its own.
    #[cfg(target_os = "macos")]
    Overlay(overlay::Overlay),
    /// This window alone, or nobody any more.
    Window,
}

/// What a control shows of the pointer.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Touch {
    Hover,
    Press,
    /// Selected, or open.
    Chosen,
}

/// Whether the control `id` is one of the things a step lets the user choose from.
fn is_option(id: &str) -> bool {
    ["icon-", "import-", "agent-", "look-"].iter().any(|group| id.starts_with(group)) && !id.starts_with("agent-default-") && !["agent-retry", "agent-sign-in"].contains(&id)
}

pub struct Onboarding {
    workbench: WeakEntity<Workbench>,
    focus: FocusHandle,
    app_root: PathBuf,
    request: Request,
    config: IntroConfig,
    clock: Rc<Clock>,
    intro: Intro,
    navigation: Navigation,
    reduces_motion: bool,
    sound: Sound,
    icon: IconVariant,
    /// The palette the background left, and when.
    palette_from: Palette,
    palette_at: f32,
    /// When the window began to appear by itself, without a light on the desktop.
    appears_at: Option<f32>,
    /// When the onboarding began to give the workbench back.
    leaves_at: Option<f32>,
    touches: HashMap<(Touch, SharedString), Motion>,
    /// The controls of the frame in reading order, which Tab walks.
    controls: Vec<SharedString>,
    focused: Option<SharedString>,
    import: import::Import,
    agents: agents::Agents,
    appearance: appearance::Appearance,
    scrubber: scrubber::Scrubber,
    ambient_frame: Option<Task<()>>,
    _watchdog: Task<()>,
}

/// What the workbench learns from its onboarding.
pub enum Event {
    /// The window is the workbench's again; the onboarding is over for good.
    Completed,
}

impl gpui::EventEmitter<Event> for Onboarding {}

impl Onboarding {
    pub fn new(request: Request, workbench: &Workbench, window: &mut Window, cx: &mut Context<Self>, owner: WeakEntity<Workbench>) -> Self {
        let muted = workbench.shared_storage.lock().unwrap().get(MUTED_KEY) == Some("true");
        let icon = IconVariant::of_setting(workbench.setting("window.appIcon").as_str().unwrap_or_default());
        let config = IntroConfig { animation_speed: request.speed, ..IntroConfig::default() };
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        cx.observe_window_activation(window, |_, _, cx| cx.notify()).detach();
        // Whatever goes wrong with the frames of the launch, the desktop gets its light and the user the window back.
        let patience = Duration::from_millis(((INTRO_END / request.speed) as u64).saturating_add(6000));
        let watchdog = cx.spawn_in(window, async move |onboarding, cx| {
            cx.background_executor().timer(patience).await;
            let _ = onboarding.update_in(cx, |onboarding, window, cx| {
                if onboarding.has_overlay() {
                    eprintln!("[onboarding] the launch did not end in time");
                    onboarding.settle(window, cx);
                }
            });
        });
        Self {
            workbench: owner,
            focus,
            app_root: workbench.app_root.clone(),
            request,
            config,
            clock: Rc::new(Clock::new(request.speed, INTRO_END)),
            intro: Intro::Window,
            navigation: Navigation::new(),
            reduces_motion: workbench.is_motion_reduced(),
            sound: Sound::new(muted),
            icon,
            // The light on the desktop is jade, whatever the icon.
            palette_from: icon.palette(),
            palette_at: f32::NEG_INFINITY,
            appears_at: None,
            leaves_at: None,
            touches: HashMap::new(),
            controls: Vec::new(),
            focused: None,
            import: import::Import::new(),
            agents: agents::Agents::new(),
            appearance: appearance::Appearance::new(workbench),
            scrubber: scrubber::Scrubber::new(),
            ambient_frame: None,
            _watchdog: watchdog,
        }
    }

    /// Starts the launch on the desktop when there is one to dim, else in the window. The window shows either way.
    pub fn start(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.start_with(self.config, window, cx);
    }

    fn start_with(&mut self, config: IntroConfig, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(target_os = "macos")]
        if !self.reduces_motion && !window.is_fullscreen() && !cfg!(test) {
            match overlay::Overlay::open(cx.weak_entity(), self.clock.clone(), config, self.icon.palette(), window, cx) {
                Ok(overlay) => {
                    self.intro = Intro::Overlay(overlay);
                    return;
                }
                Err(error) => eprintln!("[onboarding] {error:#}"),
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = config;
        self.start_in_window(window, cx);
    }

    fn start_in_window(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.intro = Intro::Window;
        let at = if self.reduces_motion { INTRO_END } else { WINDOW_INTRO_AT };
        self.clock.seek(at);
        self.clock.start();
        self.appears_at = Some(at);
        if self.clock.speed() == 1. && !self.reduces_motion {
            self.sound.play_from(Cue::Score, at);
        }
        window.activate_window();
        cx.notify();
    }

    fn has_overlay(&self) -> bool {
        #[cfg(target_os = "macos")]
        return matches!(self.intro, Intro::Overlay(_));
        #[cfg(not(target_os = "macos"))]
        false
    }

    /// Ends the launch where it is: no light, no dimming, the window with the welcome step.
    pub fn settle(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let intro = std::mem::replace(&mut self.intro, Intro::Window);
        #[cfg(target_os = "macos")]
        if let Intro::Overlay(overlay) = intro {
            overlay.close(window, cx);
            self.appears_at = Some(INTRO_END);
        }
        #[cfg(not(target_os = "macos"))]
        drop(intro);
        if self.clock.now() < INTRO_END {
            self.clock.seek(INTRO_END);
            self.sound.fade_out(Cue::Score, 900.);
        }
        self.clock.start();
        window.focus(&self.focus, cx);
        cx.notify();
    }

    /// The step the user is in.
    pub fn step(&self) -> Step {
        self.navigation.step()
    }

    /// Whether the workbench is out of sight and need not draw.
    pub fn covers(&self) -> bool {
        self.leaves_at.is_none() && !matches!(self.navigation.step(), Step::EditorReveal | Step::Completed)
    }

    fn palette(&self, now: f32) -> Palette {
        let duration = if self.reduces_motion { 1. } else { PALETTE_MS };
        self.palette_from.mix(&self.icon.palette(), progress(now, self.palette_at, duration))
    }

    fn touch(&self, touch: Touch, id: &str) -> Motion {
        self.touches.get(&(touch, SharedString::from(id.to_owned()))).copied().unwrap_or(Motion::resting(0.))
    }

    fn send_touch(&mut self, touch: Touch, id: &str, on: bool, cx: &mut Context<Self>) {
        let now = self.clock.tick();
        let duration = match touch {
            _ if self.reduces_motion => 1.,
            Touch::Hover => BUTTON_HOVER_MS,
            Touch::Press => BUTTON_PRESS_MS,
            Touch::Chosen => 300.,
        };
        self.touches.entry((touch, SharedString::from(id.to_owned()))).or_insert(Motion::resting(0.)).send(if on { 1. } else { 0. }, duration, now);
        cx.notify();
    }

    fn hover(&mut self, id: &str, on: bool, cx: &mut Context<Self>) {
        self.send_touch(Touch::Hover, id, on, cx);
        // An option that arrives under a resting pointer was not passed over.
        if on && is_option(id) && self.clock.now() >= self.navigation.changed_at() + STEP_EXIT_MS + STEP_ENTER_MS {
            self.sound.pass_over();
        }
    }

    fn is_animating(&self, now: f32) -> bool {
        now < INTRO_END
            || self.appears_at.is_some_and(|at| now - at < WINDOW_FADE_MS)
            || self.leaves_at.is_some()
            || self.navigation.is_moving(12, now)
            || now - self.palette_at < PALETTE_MS
            || self.sound.is_fading()
            || self.touches.values().any(|motion| motion.is_moving(now))
            || self.import.is_moving(now)
            || self.appearance.is_moving(now)
            || self.step() == Step::EditorReveal
    }

    /// Moves everything that follows the clock rather than the user.
    fn follow_clock(&mut self, window: &mut Window, cx: &mut Context<Self>) -> f32 {
        let now = self.clock.tick();
        self.sound.tick();
        if now >= INTRO_END && self.navigation.step() == Step::Intro && !self.has_overlay() {
            self.end_intro(window, cx);
        }
        if self.request.kind == Kind::IntroOnly && self.leaves_at.is_none() && now >= INTRO_END + INTRO_ONLY_REST_MS && !self.scrubber.is_open() {
            self.leave(now, cx);
        }
        if let Some(at) = self.leaves_at
            && now >= at + INTRO_ONLY_FADE_MS
        {
            self.complete(window, cx);
        }
        if self.step() == Step::EditorReveal && now >= self.navigation.changed_at() + self.reveal_ms() {
            self.complete(window, cx);
        }
        now
    }

    /// The launch became the welcome step, and what the later steps ask about is looked for.
    fn end_intro(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.step() != Step::Intro {
            return;
        }
        self.navigation.intro_ended();
        if self.request.kind == Kind::Full {
            self.sound.fade_in(Cue::Ambience, 5000.);
            self.import.look_for_sources(cx);
            self.detect_agents(window, cx);
        }
    }

    fn reveal_ms(&self) -> f32 {
        STEP_EXIT_MS + self.grow_ms() + REVEAL_REST_MS + REVEAL_FADE_MS
    }

    /// Fades the onboarding out over the workbench.
    fn leave(&mut self, now: f32, cx: &mut Context<Self>) {
        self.leaves_at = Some(now);
        for cue in [Cue::Score, Cue::Ambience] {
            self.sound.fade_out(cue, 500.);
        }
        if self.request.kind == Kind::Full {
            self.store(COMPLETED_KEY, "true", cx);
        }
        cx.notify();
    }

    fn complete(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.step() == Step::Completed {
            return;
        }
        self.navigation.complete();
        // The workbench drops this view, which must not happen while it draws.
        cx.defer_in(window, |_, _, cx| cx.emit(Event::Completed));
    }

    fn store(&self, key: &str, value: &str, cx: &mut Context<Self>) {
        let _ = self.workbench.update(cx, |workbench, _| {
            workbench.shared_storage.lock().unwrap().set_durable(key, value.to_owned());
        });
    }

    fn go(&mut self, step: Step, direction: Direction, cx: &mut Context<Self>) {
        let now = self.clock.tick();
        if !self.navigation.go(step, direction, now) {
            return;
        }
        self.focused = None;
        self.sound.fade_out(Cue::Score, 1400.);
        self.sound.play(match (step, direction) {
            (Step::EditorReveal, _) => Cue::Reveal,
            (_, Direction::Forward) => Cue::Advance,
            (_, Direction::Backward) => Cue::Back,
        });
        // The steps with options are silent but for what the user does there.
        if step == Step::Welcome {
            self.sound.fade_in(Cue::Ambience, 5000.);
        } else {
            self.sound.fade_out(Cue::Ambience, 900.);
        }
        if step == Step::EditorReveal {
            self.store(COMPLETED_KEY, "true", cx);
        }
        cx.notify();
        // The workbench under the reveal draws again.
        let _ = self.workbench.update(cx, |_, cx| cx.notify());
    }

    fn choose_icon(&mut self, icon: IconVariant, cx: &mut Context<Self>) {
        let now = self.clock.tick();
        self.sound.play(Cue::Icon(IconVariant::ALL.iter().position(|other| *other == icon).unwrap_or(0)));
        if icon != self.icon {
            self.palette_from = self.palette(now);
            self.palette_at = now;
            self.icon = icon;
            let _ = self.workbench.update(cx, |workbench, cx| workbench.set_onboarding_setting("window.appIcon", icon.setting().into(), cx));
        }
        cx.notify();
    }

    /// Runs the control `id`, however it was pressed.
    fn activate(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.leaves_at.is_some() || self.clock.now() < timeline::BUTTON_AT {
            return;
        }
        match id {
            "next" => self.advance(window, cx),
            "back" => {
                if let Some(step) = self.step().previous() {
                    self.go(step, Direction::Backward, cx);
                }
            }
            "skip" => {
                let now = self.clock.tick();
                self.navigation.intro_ended();
                self.finish_agents(window, cx);
                self.leave(now, cx);
            }
            "sound" => {
                let muted = !self.sound.is_muted();
                self.sound.set_muted(muted);
                self.store(MUTED_KEY, if muted { "true" } else { "false" }, cx);
                if !muted {
                    self.sound.switch(true);
                }
            }
            _ => {
                if let Some(index) = id.strip_prefix("icon-").and_then(|index| index.parse::<usize>().ok()) {
                    self.choose_icon(IconVariant::ALL[index % IconVariant::ALL.len()], cx);
                } else if let Some(id) = id.strip_prefix("import-") {
                    self.activate_import(id, window, cx);
                } else if let Some(id) = id.strip_prefix("agent-") {
                    self.activate_agent(id, window, cx);
                } else if let Some(id) = id.strip_prefix("look-") {
                    self.activate_look(id, cx);
                }
            }
        }
        cx.notify();
    }

    fn advance(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.end_intro(window, cx);
        if self.takes_import(window, cx) {
            return;
        }
        match self.step() {
            Step::AgentSelection => self.finish_agents(window, cx),
            Step::Appearance => self.finish_look(window, cx),
            _ => {}
        }
        self.go(self.step().next(), Direction::Forward, cx);
    }

    /// A key while the onboarding covers the window. Whether it took it.
    pub fn key(&mut self, keystroke: &gpui::Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let modifiers = keystroke.modifiers;
        if modifiers.platform || modifiers.control || modifiers.alt {
            return false;
        }
        if keystroke.key == "f2" && scrubber::Scrubber::is_available() {
            self.scrubber.toggle();
            cx.notify();
            return true;
        }
        if self.clock.now() < timeline::BUTTON_AT {
            if matches!(keystroke.key.as_str(), "escape" | "enter" | "space") {
                self.settle(window, cx);
            }
            return true;
        }
        match keystroke.key.as_str() {
            "tab" => self.move_focus(if modifiers.shift { -1 } else { 1 }, |_| true),
            "right" | "down" | "left" | "up" => {
                let step = if matches!(keystroke.key.as_str(), "right" | "down") { 1 } else { -1 };
                self.arrow(step, window, cx);
            }
            "enter" => {
                let id = self.focused.clone().unwrap_or("next".into());
                self.activate(&id, window, cx);
            }
            "space" => {
                if let Some(id) = self.focused.clone() {
                    self.activate(&id, window, cx);
                }
            }
            "escape" => self.activate("back", window, cx),
            _ => return true,
        }
        cx.notify();
        true
    }

    fn move_focus(&mut self, by: isize, among: impl Fn(&SharedString) -> bool) {
        let controls: Vec<_> = self.controls.iter().filter(|id| among(id)).cloned().collect();
        if controls.is_empty() {
            return;
        }
        let count = controls.len() as isize;
        let next = match self.focused.as_ref().and_then(|focused| controls.iter().position(|id| id == focused)) {
            Some(index) => (index as isize + by).rem_euclid(count),
            None if by > 0 => 0,
            None => count - 1,
        };
        let next = controls[next as usize].clone();
        if is_option(&next) && self.focused.as_ref() != Some(&next) {
            self.sound.pass_over();
        }
        self.focused = Some(next);
    }

    /// The arrows walk a row: the icons, which follow at once, or whatever group has the focus.
    fn arrow(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        if self.step() == Step::IconSelection {
            let index = IconVariant::ALL.iter().position(|icon| *icon == self.icon).unwrap_or(0) as isize;
            let id = SharedString::from(format!("icon-{}", (index + by).rem_euclid(IconVariant::ALL.len() as isize)));
            self.focused = Some(id.clone());
            return self.activate(&id, window, cx);
        }
        let group = |id: &str| id.split('-').next().unwrap_or_default().to_owned();
        let current = self.focused.as_ref().map(|id| group(id)).filter(|group| self.controls.iter().filter(|id| id.starts_with(group.as_str())).count() > 1);
        let current = current.or_else(|| self.controls.iter().map(|id| group(id)).find(|group| matches!(group.as_str(), "import" | "agent" | "look")));
        if let Some(current) = current {
            self.move_focus(by, |id| group(id) == current);
        }
    }

    /// Asks for the next frame while something moves, and for a slower one while only the background does.
    fn schedule_frame(&mut self, now: f32, window: &mut Window, cx: &mut Context<Self>) {
        if self.navigation.step() == Step::Completed {
            return;
        }
        if self.is_animating(now) {
            self.ambient_frame = None;
            window.request_animation_frame();
        } else if window.is_window_active() && !self.reduces_motion && self.clock.is_running() && self.ambient_frame.is_none() {
            self.ambient_frame = Some(cx.spawn(async move |onboarding, cx| {
                cx.background_executor().timer(Duration::from_millis(33)).await;
                let _ = onboarding.update(cx, |onboarding, cx| {
                    onboarding.ambient_frame = None;
                    cx.notify();
                });
            }));
        }
    }

    /// How much of the window is the onboarding's while it leaves.
    fn presence(&self, now: f32) -> f32 {
        self.leaves_at.map_or(1., |at| 1. - smoothstep((now - at) / INTRO_ONLY_FADE_MS))
    }
}

#[cfg(test)]
mod tests;
