//! The launch sequence as a function of time: what the desktop's dimming, the light, the logo and the first words look
//! like after a number of milliseconds. Nothing here reads a clock, touches a window or draws.
//!
//! To tune the launch, change [`IntroConfig`], [`GLOW_KEYFRAMES`] and the `*_AT` constants.

/// Every timing below is in milliseconds from the first frame.
pub const LOGO_AT: f32 = 4000.;
pub const LOGO_MS: f32 = 2150.;
pub const WAND_AT: f32 = 4050.;
pub const STAR_AT: f32 = 4480.;
pub const DRAW_MS: f32 = 850.;
/// The star is at its largest: its cue sounds and its light runs over the window.
pub const STAR_RINGS_AT: f32 = STAR_AT + 0.65 * DRAW_MS;
pub const HEADLINE_AT: f32 = 5390.;
pub const SUBTITLE_AT: f32 = 5530.;
pub const BUTTON_AT: f32 = 5670.;
pub const RISE_MS: f32 = 650.;
/// When the last element rests.
pub const INTRO_END: f32 = BUTTON_AT + RISE_MS;
/// How long the last of the dimming takes to leave once the window is there.
pub const UNDIM_MS: f32 = 700.;

pub const BUTTON_HOVER_MS: f32 = 150.;
pub const BUTTON_PRESS_MS: f32 = 100.;
/// When the rings of a step change have covered the window, and when they have left it again.
pub const STEP_COVER_MS: f32 = 520.;
pub const STEP_SWEEP_MS: f32 = 1060.;
/// The rings that bring another icon's colors, and when the words on them change theirs.
pub const REPAINT_MS: f32 = 1000.;
pub const REPAINT_FLIP_MS: f32 = 230.;
/// The rings that fill or empty a card.
pub const BURST_MS: f32 = 1100.;
pub const EDITOR_REVEAL_MS: f32 = 850.;

/// What shapes the desktop part of the launch. Times are fractions of `duration_ms`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct IntroConfig {
    pub duration_ms: f32,
    pub dim_start: f32,
    pub dim_peak: f32,
    pub dim_release: f32,
    pub maximum_dim_opacity: f32,
    /// What is left of the dimming when the window has formed.
    pub settled_dim_opacity: f32,
    /// The glow's size as a share of the display's shorter side.
    pub glow_width_ratio: f32,
    pub glow_height_ratio: f32,
    pub glow_softness: f32,
    pub glow_brightness: f32,
    pub reveal_start: f32,
    pub target_corner_radius: f32,
    pub window_width_ratio: f32,
    pub window_height_ratio: f32,
    /// 1 is real time; `--onboarding-slow-motion` runs at a quarter of it.
    pub animation_speed: f32,
}

impl Default for IntroConfig {
    fn default() -> Self {
        Self {
            duration_ms: 4450.,
            dim_start: 0.09,
            dim_peak: 0.37,
            dim_release: 0.76,
            maximum_dim_opacity: 0.831,
            settled_dim_opacity: 0.267,
            glow_width_ratio: 0.24,
            glow_height_ratio: 0.21,
            glow_softness: 28.,
            glow_brightness: 1.4,
            reveal_start: 0.75,
            target_corner_radius: 16.,
            window_width_ratio: 0.84,
            window_height_ratio: 0.78,
            animation_speed: 1.,
        }
    }
}

/// A rectangle in logical pixels from the display's top left corner.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

impl Rect {
    pub fn center(&self) -> [f32; 2] {
        [self.x + self.width / 2., self.y + self.height / 2.]
    }
}

/// The display and the window that forms on it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Viewport {
    pub width: f32,
    pub height: f32,
    pub window: Rect,
}

/// The window's place in the usable part of a display: centered, whole pixels, neither cramped nor vast.
pub fn window_rect(usable: Rect, config: &IntroConfig) -> Rect {
    let fit = |available: f32, ratio: f32, least: f32, most: f32| (available * ratio).clamp(least.min(available), most.max(least)).min(available).max(1.).round();
    let width = fit(usable.width, config.window_width_ratio, 760., 1560.);
    let height = fit(usable.height, config.window_height_ratio, 560., 1040.);
    Rect { x: (usable.x + (usable.width - width) / 2.).round(), y: (usable.y + (usable.height - height) / 2.).round(), width, height }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct GlowKeyframe {
    pub time: f32,
    pub opacity: f32,
    pub rotation_degrees: f32,
    pub scale_x: f32,
    pub scale_y: f32,
}

const fn glow(time: f32, opacity: f32, rotation_degrees: f32, scale_x: f32, scale_y: f32) -> GlowKeyframe {
    GlowKeyframe { time, opacity, rotation_degrees, scale_x, scale_y }
}

pub const GLOW_KEYFRAMES: [GlowKeyframe; 7] = [
    glow(0., 0., 0., 0.25, 0.25),
    glow(0.14, 0., 0., 0.25, 0.25),
    glow(0.31, 1., 75., 1.02, 1.02),
    glow(0.55, 1., 218., 0.92, 1.14),
    glow(0.76, 1., 365., 1.15, 0.92),
    glow(0.87, 0.8, 435., 1.65, 2.),
    glow(1., 0., 450., 2., 3.),
];

pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

pub fn smoothstep(t: f32) -> f32 {
    let t = t.clamp(0., 1.);
    t * t * (3. - 2. * t)
}

/// How far `elapsed` is through a span, from 0 to 1.
pub fn progress(elapsed: f32, start: f32, duration: f32) -> f32 {
    ((elapsed - start) / duration.max(1.)).clamp(0., 1.)
}

/// CSS `cubic-bezier`.
pub fn cubic_bezier(x: f32, x1: f32, y1: f32, x2: f32, y2: f32) -> f32 {
    let x = x.clamp(0., 1.);
    if x == 0. || x == 1. {
        return x;
    }
    let sample = |t: f32, a: f32, b: f32| {
        let u = 1. - t;
        3. * u * u * t * a + 3. * u * t * t * b + t * t * t
    };
    let (mut low, mut high) = (0., 1.);
    for _ in 0..18 {
        let middle = (low + high) * 0.5;
        if sample(middle, x1, x2) < x { low = middle } else { high = middle }
    }
    sample((low + high) * 0.5, y1, y2)
}

pub fn reveal_easing(t: f32) -> f32 {
    cubic_bezier(t, 0.5, 0., 0.18, 1.)
}

/// How words, buttons and steps arrive.
pub fn rise_easing(t: f32) -> f32 {
    cubic_bezier(t, 0.18, 0.8, 0.24, 1.)
}

pub fn editor_easing(t: f32) -> f32 {
    cubic_bezier(t, 0.2, 0.8, 0.18, 1.)
}

/// One channel of [`GLOW_KEYFRAMES`] through a monotone cubic (Fritsch and Carlson), so that it neither stops at a
/// keyframe nor overshoots one.
fn sample_channel(t: f32, channel: impl Fn(&GlowKeyframe) -> f32) -> f32 {
    const COUNT: usize = GLOW_KEYFRAMES.len();
    let slope = |index: usize| (channel(&GLOW_KEYFRAMES[index + 1]) - channel(&GLOW_KEYFRAMES[index])) / (GLOW_KEYFRAMES[index + 1].time - GLOW_KEYFRAMES[index].time);
    let tangent = |index: usize| {
        if index == 0 || index == COUNT - 1 {
            return 0.;
        }
        let (before, after) = (slope(index - 1), slope(index));
        if before * after <= 0. { 0. } else { 2. * before * after / (before + after) }
    };
    let index = GLOW_KEYFRAMES.windows(2).position(|pair| t <= pair[1].time).unwrap_or(COUNT - 2);
    let (from, to) = (&GLOW_KEYFRAMES[index], &GLOW_KEYFRAMES[index + 1]);
    let span = to.time - from.time;
    let x = ((t - from.time) / span).clamp(0., 1.);
    let (x2, x3) = (x * x, x * x * x);
    (2. * x3 - 3. * x2 + 1.) * channel(from) + (x3 - 2. * x2 + x) * span * tangent(index) + (3. * x2 - 2. * x3) * channel(to) + (x3 - x2) * span * tangent(index + 1)
}

pub fn sample_glow(t: f32) -> GlowKeyframe {
    let t = t.clamp(0., 1.);
    GlowKeyframe {
        time: t,
        opacity: sample_channel(t, |key| key.opacity).clamp(0., 1.),
        rotation_degrees: sample_channel(t, |key| key.rotation_degrees),
        scale_x: sample_channel(t, |key| key.scale_x),
        scale_y: sample_channel(t, |key| key.scale_y),
    }
}

/// The dimming while the light is on the desktop, for `t` from 0 to 1.
pub fn desktop_dim_opacity(t: f32, config: &IntroConfig) -> f32 {
    let most = config.maximum_dim_opacity;
    if t < config.dim_release {
        smoothstep((t - config.dim_start) / (config.dim_peak - config.dim_start)) * most
    } else {
        lerp(most, config.settled_dim_opacity, smoothstep((t - config.dim_release) / (1. - config.dim_release)))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntroPhase {
    Preparing,
    DimmingDesktop,
    GlowEmergence,
    GlowIdle,
    WindowReveal,
    WindowHandoff,
    LogoReveal,
    WelcomeReveal,
    Finished,
}

/// The light and the dimming at one moment. Lengths are logical pixels on the display.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct IntroFrame {
    pub phase: IntroPhase,
    pub dim: f32,
    pub center: [f32; 2],
    pub half_size: [f32; 2],
    pub corner_radius: f32,
    pub softness: f32,
    pub brightness: f32,
    pub opacity: f32,
    /// Radians.
    pub rotation: f32,
    /// 0 while it is a glow, 1 once it is the window.
    pub morph: f32,
    /// How much of the glow's color has become the onboarding background.
    pub background: f32,
    pub shadow: f32,
}

fn phase(elapsed: f32, config: &IntroConfig) -> IntroPhase {
    let t = elapsed / config.duration_ms;
    match t {
        _ if elapsed <= 0. => IntroPhase::Preparing,
        _ if t < GLOW_KEYFRAMES[1].time => IntroPhase::DimmingDesktop,
        _ if t < GLOW_KEYFRAMES[2].time => IntroPhase::GlowEmergence,
        _ if t < config.reveal_start => IntroPhase::GlowIdle,
        _ if t < 1. => IntroPhase::WindowReveal,
        _ if elapsed < STAR_AT.max(config.duration_ms) => IntroPhase::WindowHandoff,
        _ if elapsed < HEADLINE_AT => IntroPhase::LogoReveal,
        _ if elapsed < INTRO_END => IntroPhase::WelcomeReveal,
        _ => IntroPhase::Finished,
    }
}

pub fn sample_intro(elapsed: f32, viewport: &Viewport, config: &IntroConfig) -> IntroFrame {
    let elapsed = if elapsed.is_finite() { elapsed.max(0.) } else { config.duration_ms };
    let t = (elapsed / config.duration_ms).min(1.);
    let glow = sample_glow(t.min(GLOW_KEYFRAMES[4].time));
    let raw = ((t - config.reveal_start) / (1. - config.reveal_start)).clamp(0., 1.);
    let p = reveal_easing(raw);

    let side = viewport.width.min(viewport.height).max(1.);
    let half_glow = [side * config.glow_width_ratio * glow.scale_x / 2., side * config.glow_height_ratio * glow.scale_y / 2.];
    let half_window = [viewport.window.width / 2., viewport.window.height / 2.];
    let half_size = [lerp(half_glow[0], half_window[0], p).max(1.), lerp(half_glow[1], half_window[1], p).max(1.)];
    let target = viewport.window.center();
    // The glow blurs out before it gathers into an edge.
    let soft = lerp(config.glow_softness, 90., smoothstep(raw / 0.3));
    let dim = desktop_dim_opacity(t, config) * (1. - smoothstep((elapsed - config.duration_ms) / UNDIM_MS));
    IntroFrame {
        phase: phase(elapsed, config),
        dim,
        center: [lerp(viewport.width * 0.5, target[0], p), lerp(viewport.height * 0.47, target[1], p)],
        half_size,
        corner_radius: lerp(half_glow[0].min(half_glow[1]).max(1.), config.target_corner_radius, p),
        softness: lerp(soft, 1., p),
        brightness: lerp(lerp(config.glow_brightness, 2., smoothstep(raw / 0.3)), 1., p),
        // The one shape never leaves: only its halo does, with `morph`.
        opacity: glow.opacity,
        // On to the next upright position, always forwards.
        rotation: lerp(sample_glow(t).rotation_degrees, 540., p).to_radians(),
        morph: p,
        background: smoothstep((p - 0.25) / 0.7),
        shadow: smoothstep((raw - 0.55) / 0.45),
    }
}

/// The logo in the middle of the forming window, then on its way to its place above the headline.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LogoFrame {
    /// Down from its place, as a share of the window's height.
    pub drop: f32,
    pub scale: f32,
    pub opacity: f32,
    /// The wand grows out of its lower end.
    pub wand: f32,
    pub star_opacity: f32,
    pub star_scale: f32,
    pub star_degrees: f32,
}

impl LogoFrame {
    pub const RESTING: Self = Self { drop: 0., scale: 1., opacity: 1., wand: 1., star_opacity: 1., star_scale: 1., star_degrees: 0. };
}

pub fn sample_logo(elapsed: f32) -> LogoFrame {
    if elapsed.is_nan() {
        return LogoFrame::RESTING;
    }
    let t = progress(elapsed, LOGO_AT, LOGO_MS);
    let arrives = rise_easing(t / 0.48);
    let leaves = cubic_bezier((t - 0.58) / 0.42, 0.45, 0., 0.15, 1.);
    let star = progress(elapsed, STAR_AT, DRAW_MS);
    let (grows, settles) = (rise_easing(star / 0.65), smoothstep((star - 0.65) / 0.35));
    LogoFrame {
        drop: 0.12 * (1. - leaves),
        scale: lerp(lerp(0.65, 1.12, arrives), 1., leaves),
        opacity: smoothstep(t / 0.3),
        wand: rise_easing(progress(elapsed, WAND_AT, DRAW_MS)),
        star_opacity: smoothstep(star / 0.4),
        star_scale: lerp(1.25 * grows, 1., settles),
        star_degrees: lerp(lerp(-90., 12., grows), 0., settles),
    }
}

/// How visible something that starts to rise at `at` is, and how far below its place it still is (1 to 0).
pub fn sample_rise(elapsed: f32, at: f32, duration: f32) -> (f32, f32) {
    let t = progress(elapsed, at, duration);
    (smoothstep(t * 1.25), 1. - rise_easing(t))
}

#[cfg(test)]
mod tests;
