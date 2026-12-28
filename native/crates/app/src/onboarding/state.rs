//! Which step the onboarding shows and how it goes from one to the next. Times are [`super::clock::Clock`]'s.

use super::timeline::{ELEMENT_STAGGER_MS, STEP_ENTER_MS, STEP_EXIT_MS, exit_easing, progress, rise_easing, smoothstep};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Step {
    Intro,
    Welcome,
    IconSelection,
    SettingsImport,
    AgentSelection,
    Appearance,
    EditorReveal,
    Completed,
}

/// The steps with a dot of their own.
pub const PAGES: [Step; 5] = [Step::Welcome, Step::IconSelection, Step::SettingsImport, Step::AgentSelection, Step::Appearance];

impl Step {
    pub fn next(self) -> Step {
        match self {
            Step::Intro => Step::Welcome,
            Step::Welcome => Step::IconSelection,
            Step::IconSelection => Step::SettingsImport,
            Step::SettingsImport => Step::AgentSelection,
            Step::AgentSelection => Step::Appearance,
            Step::Appearance => Step::EditorReveal,
            Step::EditorReveal | Step::Completed => Step::Completed,
        }
    }

    pub fn previous(self) -> Option<Step> {
        match self {
            Step::IconSelection => Some(Step::Welcome),
            Step::SettingsImport => Some(Step::IconSelection),
            Step::AgentSelection => Some(Step::SettingsImport),
            Step::Appearance => Some(Step::AgentSelection),
            Step::Intro | Step::Welcome | Step::EditorReveal | Step::Completed => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Direction {
    Forward,
    Backward,
}

/// The step on screen, with the one it replaced for as long as that leaves.
#[derive(Clone, Copy, Debug)]
pub struct Navigation {
    step: Step,
    leaving: Option<Step>,
    direction: Direction,
    changed_at: f32,
}

impl Navigation {
    pub fn new() -> Self {
        Self { step: Step::Intro, leaving: None, direction: Direction::Forward, changed_at: f32::NEG_INFINITY }
    }

    /// The step the user is in, from the moment they asked for it.
    pub fn step(&self) -> Step {
        self.step
    }

    pub fn changed_at(&self) -> f32 {
        self.changed_at
    }

    /// The launch became the welcome step: nothing moves, its elements are where the launch put them.
    pub fn intro_ended(&mut self) {
        if self.step == Step::Intro {
            self.step = Step::Welcome;
        }
    }

    /// Whether it took: a second press while the last step still leaves does not skip one.
    pub fn go(&mut self, step: Step, direction: Direction, now: f32) -> bool {
        if step == self.step || self.is_leaving(now) || matches!(self.step, Step::EditorReveal | Step::Completed) {
            return false;
        }
        *self = Self { step, leaving: Some(self.step), direction, changed_at: now };
        true
    }

    #[cfg(test)]
    pub fn advance(&mut self, now: f32) -> bool {
        self.go(self.step.next(), Direction::Forward, now)
    }

    #[cfg(test)]
    pub fn back(&mut self, now: f32) -> bool {
        self.step.previous().is_some_and(|step| self.go(step, Direction::Backward, now))
    }

    pub fn complete(&mut self) {
        *self = Self { step: Step::Completed, ..Self::new() };
    }

    fn is_leaving(&self, now: f32) -> bool {
        self.leaving.is_some() && now - self.changed_at < STEP_EXIT_MS
    }

    /// The step to draw.
    pub fn shown(&self, now: f32) -> Step {
        self.leaving.filter(|_| self.is_leaving(now)).unwrap_or(self.step)
    }

    /// The opacity and the offset in pixels of the shown step's `index`th element.
    pub fn motion(&self, index: usize, now: f32) -> (f32, f32) {
        let sign = if self.direction == Direction::Forward { 1. } else { -1. };
        if self.is_leaving(now) {
            let gone = exit_easing(progress(now, self.changed_at, STEP_EXIT_MS));
            return (1. - gone, -12. * gone * sign);
        }
        let entered = progress(now, self.changed_at + STEP_EXIT_MS + index as f32 * ELEMENT_STAGGER_MS, STEP_ENTER_MS);
        (smoothstep(entered * 1.25), 20. * (1. - rise_easing(entered)) * sign)
    }

    /// Whether anything of the shown step, with up to `elements` of them, still moves.
    pub fn is_moving(&self, elements: usize, now: f32) -> bool {
        now - self.changed_at < STEP_EXIT_MS + elements as f32 * ELEMENT_STAGGER_MS + STEP_ENTER_MS
    }
}

/// A value on its way to another, from wherever it was when it was sent there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Motion {
    from: f32,
    to: f32,
    at: f32,
    duration: f32,
}

impl Motion {
    pub fn resting(value: f32) -> Self {
        Self { from: value, to: value, at: f32::NEG_INFINITY, duration: 1. }
    }

    pub fn value(&self, now: f32) -> f32 {
        let t = progress(now, self.at, self.duration);
        self.from + (self.to - self.from) * rise_easing(t)
    }

    /// The same with a single small overshoot.
    pub fn sprung(&self, now: f32) -> f32 {
        let t = progress(now, self.at, self.duration);
        let spring = 1. - (1. - t).powi(3) * (t * std::f32::consts::PI * 1.35).cos();
        self.from + (self.to - self.from) * if t >= 1. { 1. } else { spring }
    }

    pub fn target(&self) -> f32 {
        self.to
    }

    pub fn send(&mut self, to: f32, duration: f32, now: f32) {
        if to != self.to {
            *self = Self { from: self.value(now), to, at: now, duration };
        }
    }

    pub fn is_moving(&self, now: f32) -> bool {
        now - self.at < self.duration
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_step_leads_to_the_next_and_back() {
        let (mut navigation, mut now) = (Navigation::new(), 7000.);
        navigation.intro_ended();
        let mut steps = vec![navigation.step()];
        while navigation.step() != Step::EditorReveal {
            assert!(navigation.advance(now));
            steps.push(navigation.step());
            now += 1000.;
        }
        assert_eq!(steps, [PAGES.as_slice(), &[Step::EditorReveal]].concat());
        assert!(!navigation.advance(now), "the reveal ends by itself");

        let mut navigation = Navigation { step: Step::Appearance, ..Navigation::new() };
        for step in PAGES.iter().rev().skip(1) {
            assert!(navigation.back(now));
            assert_eq!(navigation.step(), *step);
            now += 1000.;
        }
        assert!(!navigation.back(now), "there is nothing before the welcome");
    }

    #[test]
    fn a_double_press_moves_one_step() {
        let mut navigation = Navigation { step: Step::Welcome, ..Navigation::new() };
        assert!(navigation.advance(1000.));
        assert!(!navigation.advance(1100.));
        assert_eq!(navigation.step(), Step::IconSelection);
        assert_eq!(navigation.shown(1100.), Step::Welcome);
        assert_eq!(navigation.shown(1000. + STEP_EXIT_MS), Step::IconSelection);
        assert!(navigation.advance(1000. + STEP_EXIT_MS));
    }

    #[test]
    fn steps_leave_up_and_arrive_from_below_and_the_other_way_back() {
        let mut navigation = Navigation { step: Step::Welcome, ..Navigation::new() };
        navigation.advance(0.);
        let (opacity, offset) = navigation.motion(0, 150.);
        assert!(opacity < 1. && offset < 0.);
        assert_eq!(navigation.motion(0, STEP_EXIT_MS), (0., 20.));
        assert!(navigation.motion(2, 400.).0 < navigation.motion(0, 400.).0, "one after the other");
        assert_eq!(navigation.motion(3, 2000.), (1., 0.));
        assert!(!navigation.is_moving(4, 2000.));
        navigation.back(2000.);
        assert!(navigation.motion(0, 2150.).1 > 0.);
        assert_eq!(navigation.motion(0, 2000. + STEP_EXIT_MS), (0., -20.));
    }

    #[test]
    fn a_motion_turns_around_where_it_is() {
        let mut motion = Motion::resting(0.);
        motion.send(1., 100., 0.);
        let half = motion.value(50.);
        motion.send(0., 100., 50.);
        assert_eq!(motion.value(50.), half);
        assert_eq!(motion.value(150.), 0.);
        assert_eq!(motion.sprung(150.), 0.);
    }
}
