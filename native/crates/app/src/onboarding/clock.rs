//! The time every window and transition of the onboarding shares.

use std::cell::Cell;
use std::time::Instant;

/// A frame later than this is a stall, such as a debugger or a sleeping Mac: the launch goes on from where it was.
const LONGEST_INTRO_STEP: f32 = 2000.;
/// After the launch nothing keeps time with a sound, and a window without frames is simply still.
const LONGEST_AMBIENT_STEP: f32 = 100.;

/// Milliseconds since the first frame. Both windows of the launch tick the same clock, so the picture they share never
/// differs between them.
pub struct Clock {
    elapsed: Cell<f32>,
    last: Cell<Option<Instant>>,
    speed: Cell<f32>,
    running: Cell<bool>,
    intro_end: f32,
}

impl Clock {
    pub fn new(speed: f32, intro_end: f32) -> Self {
        Self { elapsed: Cell::new(0.), last: Cell::new(None), speed: Cell::new(speed), running: Cell::new(false), intro_end }
    }

    pub fn now(&self) -> f32 {
        self.elapsed.get()
    }

    pub fn is_running(&self) -> bool {
        self.running.get()
    }

    pub fn start(&self) {
        self.running.set(true);
        self.last.set(None);
    }

    pub fn pause(&self) {
        self.running.set(false);
    }

    pub fn speed(&self) -> f32 {
        self.speed.get()
    }

    pub fn set_speed(&self, speed: f32) {
        self.speed.set(speed);
    }

    /// Goes to `elapsed`, wherever the clock was.
    pub fn seek(&self, elapsed: f32) {
        self.elapsed.set(elapsed.max(0.));
        self.last.set(None);
    }

    pub fn tick(&self) -> f32 {
        self.tick_at(Instant::now())
    }

    fn tick_at(&self, now: Instant) -> f32 {
        let last = self.last.replace(Some(now));
        if self.running.get()
            && let Some(last) = last
        {
            let longest = if self.elapsed.get() < self.intro_end { LONGEST_INTRO_STEP } else { LONGEST_AMBIENT_STEP };
            let passed = now.saturating_duration_since(last).as_secs_f32() * 1000.;
            self.elapsed.set(self.elapsed.get() + passed.min(longest) * self.speed.get());
        }
        self.elapsed.get()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn it_runs_at_its_speed_and_not_before_it_starts() {
        let (clock, start) = (Clock::new(0.25, 6000.), Instant::now());
        clock.tick_at(start);
        assert_eq!(clock.tick_at(start + Duration::from_millis(400)), 0.);
        clock.start();
        clock.tick_at(start);
        assert_eq!(clock.tick_at(start + Duration::from_millis(400)).round(), 100.);
        clock.pause();
        assert_eq!(clock.tick_at(start + Duration::from_millis(900)).round(), 100.);
    }

    #[test]
    fn a_stall_is_not_skipped_over() {
        let (clock, start) = (Clock::new(1., 6000.), Instant::now());
        clock.start();
        clock.tick_at(start);
        assert_eq!(clock.tick_at(start + Duration::from_secs(60)), LONGEST_INTRO_STEP);
        clock.seek(6000.);
        clock.tick_at(start);
        assert_eq!(clock.tick_at(start + Duration::from_secs(60)), 6000. + LONGEST_AMBIENT_STEP);
    }
}
