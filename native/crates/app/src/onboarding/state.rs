//! Which step the onboarding shows and how it goes from one to the next. Times are [`super::clock::Clock`]'s.

use super::timeline::{STEP_COVER_MS, STEP_SWEEP_MS, progress, rise_easing};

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

/// The step on screen, with the one it replaced for as long as the rings take to cover that.
#[derive(Clone, Copy, Debug)]
pub struct Navigation {
    step: Step,
    leaving: Option<Step>,
    changed_at: f32,
}

impl Navigation {
    pub fn new() -> Self {
        Self { step: Step::Intro, leaving: None, changed_at: f32::NEG_INFINITY }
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

    /// Whether it took: a second press while the last step is still being covered does not skip one.
    pub fn go(&mut self, step: Step, now: f32) -> bool {
        if step == self.step || self.is_covering(now) || matches!(self.step, Step::EditorReveal | Step::Completed) {
            return false;
        }
        *self = Self { step, leaving: Some(self.step), changed_at: now };
        true
    }

    #[cfg(test)]
    pub fn advance(&mut self, now: f32) -> bool {
        self.go(self.step.next(), now)
    }

    #[cfg(test)]
    pub fn back(&mut self, now: f32) -> bool {
        self.step.previous().is_some_and(|step| self.go(step, now))
    }

    pub fn complete(&mut self) {
        *self = Self { step: Step::Completed, ..Self::new() };
    }

    /// Whether the rings still close over the last step.
    pub fn is_covering(&self, now: f32) -> bool {
        self.leaving.is_some() && now - self.changed_at < STEP_COVER_MS
    }

    /// The step to draw, when the rings take `cover` milliseconds to close.
    pub fn shown(&self, cover: f32, now: f32) -> Step {
        self.leaving.filter(|_| now - self.changed_at < cover).unwrap_or(self.step)
    }

    /// Whether the rings of the last change are still on screen.
    pub fn is_sweeping(&self, now: f32) -> bool {
        now - self.changed_at < STEP_SWEEP_MS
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
        assert!(!navigation.advance(1000. + STEP_COVER_MS - 1.));
        assert!(navigation.advance(1000. + STEP_COVER_MS));
    }

    #[test]
    fn a_step_changes_under_the_rings_or_at_once_without_them() {
        let mut navigation = Navigation { step: Step::Welcome, ..Navigation::new() };
        assert!(!navigation.is_sweeping(0.));
        navigation.advance(0.);
        assert_eq!(navigation.shown(STEP_COVER_MS, STEP_COVER_MS - 1.), Step::Welcome);
        assert_eq!(navigation.shown(STEP_COVER_MS, STEP_COVER_MS), Step::IconSelection);
        assert_eq!(navigation.shown(0., 0.), Step::IconSelection, "with reduced motion");
        assert!(navigation.is_sweeping(STEP_COVER_MS) && !navigation.is_sweeping(STEP_SWEEP_MS));
    }

    #[test]
    fn a_motion_turns_around_where_it_is() {
        let mut motion = Motion::resting(0.);
        motion.send(1., 100., 0.);
        let half = motion.value(50.);
        motion.send(0., 100., 50.);
        assert_eq!(motion.value(50.), half);
        assert_eq!(motion.value(150.), 0.);
    }
}
