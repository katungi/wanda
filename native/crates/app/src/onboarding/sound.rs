//! The onboarding's sounds, which `port/tools/generate/onboarding-sounds.py` writes: the score of the launch, a quiet
//! loop under the welcome, chimes for going from step to step, and dry clicks for the options in them. Heard on macOS; elsewhere the onboarding is silent.

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Cue {
    Score,
    Ambience,
    Advance,
    Back,
    /// An option passed over, in one of [`TICKS`] grains.
    Tick(usize),
    /// An option chosen.
    Press,
    /// An option given up.
    Release,
    Done,
    Reveal,
    Icon(usize),
}

const TICKS: usize = 3;
/// Options passed over faster than this share a tick.
const TICK_GAP: std::time::Duration = std::time::Duration::from_millis(40);

/// How loud each is, from 0 to 1.
#[cfg(all(target_os = "macos", not(test)))]
fn volume(cue: Cue) -> f32 {
    match cue {
        Cue::Score => 0.6,
        Cue::Ambience => 0.16,
        Cue::Advance | Cue::Back => 0.4,
        Cue::Tick(_) => 0.22,
        Cue::Press => 0.5,
        Cue::Release => 0.42,
        Cue::Icon(_) => 0.42,
        Cue::Done => 0.5,
        Cue::Reveal => 0.6,
    }
}

#[cfg(all(target_os = "macos", not(test)))]
fn media(cue: Cue) -> &'static [u8] {
    const ICONS: [&[u8]; 5] = [
        include_bytes!("media/icon-0.mp3"),
        include_bytes!("media/icon-1.mp3"),
        include_bytes!("media/icon-2.mp3"),
        include_bytes!("media/icon-3.mp3"),
        include_bytes!("media/icon-4.mp3"),
    ];
    const GRAINS: [&[u8]; TICKS] = [include_bytes!("media/tick-0.wav"), include_bytes!("media/tick-1.wav"), include_bytes!("media/tick-2.wav")];
    match cue {
        Cue::Score => include_bytes!("media/score.mp3"),
        Cue::Ambience => include_bytes!("media/ambience.mp3"),
        Cue::Advance => include_bytes!("media/advance.mp3"),
        Cue::Back => include_bytes!("media/back.mp3"),
        Cue::Tick(index) => GRAINS[index % TICKS],
        Cue::Press => include_bytes!("media/press.wav"),
        Cue::Release => include_bytes!("media/release.wav"),
        Cue::Done => include_bytes!("media/done.mp3"),
        Cue::Reveal => include_bytes!("media/reveal.mp3"),
        Cue::Icon(index) => ICONS[index % ICONS.len()],
    }
}

/// A sound that plays, with the loudness it goes to and how much it changes per millisecond.
struct Voice {
    cue: Cue,
    level: f32,
    target: f32,
    rate: f32,
    #[cfg(all(target_os = "macos", not(test)))]
    sound: objc2::rc::Retained<objc2_app_kit::NSSound>,
}

impl Voice {
    fn apply(&self, _muted: bool) {
        #[cfg(all(target_os = "macos", not(test)))]
        self.sound.setVolume(if _muted { 0. } else { self.level * volume(self.cue) });
    }

    fn stop(&self) {
        #[cfg(all(target_os = "macos", not(test)))]
        self.sound.stop();
    }
}

/// Plays the cues and fades them. Muted sounds keep playing silently, so that unmuting joins them where they are.
pub struct Sound {
    voices: Vec<Voice>,
    muted: bool,
    last_tick: Option<std::time::Instant>,
    /// How many options were passed over, and when the last was.
    passed: usize,
    passed_at: Option<std::time::Instant>,
}

impl Sound {
    pub fn new(muted: bool) -> Self {
        Self { voices: Vec::new(), muted, last_tick: None, passed: 0, passed_at: None }
    }

    pub fn is_muted(&self) -> bool {
        self.muted
    }

    pub fn set_muted(&mut self, muted: bool) {
        self.muted = muted;
        self.voices.iter().for_each(|voice| voice.apply(muted));
    }

    pub fn play(&mut self, cue: Cue) {
        self.fade_in(cue, 0.);
    }

    /// The small tick of an option the pointer or the focus came to.
    pub fn pass_over(&mut self) {
        self.pass_over_at(std::time::Instant::now());
    }

    fn pass_over_at(&mut self, now: std::time::Instant) {
        if self.passed_at.is_none_or(|at| now.duration_since(at) >= TICK_GAP) {
            self.passed_at = Some(now);
            self.passed += 1;
            self.play(Cue::Tick(self.passed % TICKS));
        }
    }

    /// The click of an option that was chosen or given up.
    pub fn switch(&mut self, on: bool) {
        self.play(if on { Cue::Press } else { Cue::Release });
    }

    /// Starts `cue` where it would be after `elapsed` milliseconds.
    pub fn play_from(&mut self, cue: Cue, _elapsed: f32) {
        self.play(cue);
        #[cfg(all(target_os = "macos", not(test)))]
        if let Some(voice) = self.voices.last() {
            voice.sound.setCurrentTime(f64::from(_elapsed) / 1000.);
        }
    }

    /// Starts `cue` and brings it to its volume over `duration` milliseconds.
    pub fn fade_in(&mut self, cue: Cue, duration: f32) {
        self.stop(cue);
        #[cfg(all(target_os = "macos", not(test)))]
        let sound = {
            use objc2::AllocAnyThread;
            let data = objc2_foundation::NSData::with_bytes(media(cue));
            let Some(sound) = objc2_app_kit::NSSound::initWithData(objc2_app_kit::NSSound::alloc(), &data) else { return };
            sound.setLoops(cue == Cue::Ambience);
            sound
        };
        let level = if duration > 0. { 0. } else { 1. };
        let voice = Voice {
            cue,
            level,
            target: 1.,
            rate: 1. / duration.max(1.),
            #[cfg(all(target_os = "macos", not(test)))]
            sound,
        };
        voice.apply(self.muted);
        #[cfg(all(target_os = "macos", not(test)))]
        voice.sound.play();
        self.voices.push(voice);
    }

    /// Lets `cue` go over `duration` milliseconds.
    pub fn fade_out(&mut self, cue: Cue, duration: f32) {
        for voice in self.voices.iter_mut().filter(|voice| voice.cue == cue) {
            voice.target = 0.;
            voice.rate = 1. / duration.max(1.);
        }
    }

    pub fn stop(&mut self, cue: Cue) {
        self.voices.retain(|voice| {
            if voice.cue == cue {
                voice.stop();
            }
            voice.cue != cue
        });
    }

    #[cfg(test)]
    pub fn is_playing(&self, cue: Cue) -> bool {
        self.voices.iter().any(|voice| voice.cue == cue && voice.target > 0.)
    }

    pub fn is_fading(&self) -> bool {
        self.voices.iter().any(|voice| voice.level != voice.target)
    }

    /// Moves the fades on; called with every frame.
    pub fn tick(&mut self) {
        let now = std::time::Instant::now();
        let passed = self.last_tick.replace(now).map_or(0., |last| (now - last).as_secs_f32() * 1000.);
        self.advance(passed);
    }

    fn advance(&mut self, passed: f32) {
        let muted = self.muted;
        self.voices.retain_mut(|voice| {
            if voice.level != voice.target {
                let step = voice.rate * passed;
                voice.level += (voice.target - voice.level).clamp(-step, step);
                voice.apply(muted);
            }
            let silent = voice.level <= 0. && voice.target <= 0.;
            if silent {
                voice.stop();
            }
            !silent
        });
    }
}

impl Drop for Sound {
    fn drop(&mut self) {
        // The last chime rings out by itself; a loop would never end.
        self.stop(Cue::Ambience);
        self.stop(Cue::Score);
        #[cfg(all(target_os = "macos", not(test)))]
        for voice in self.voices.drain(..) {
            // AppKit silences a sound that is released; these few last chimes stay until the process ends.
            std::mem::forget(voice.sound);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sounds_fade_in_and_out_and_then_are_gone() {
        let mut sound = Sound::new(false);
        sound.fade_in(Cue::Ambience, 1000.);
        sound.advance(500.);
        assert_eq!(sound.voices[0].level, 0.5);
        sound.advance(5000.);
        assert!(!sound.is_fading());
        sound.fade_out(Cue::Ambience, 600.);
        assert!(!sound.is_playing(Cue::Ambience));
        sound.advance(300.);
        assert_eq!(sound.voices.len(), 1);
        sound.advance(400.);
        assert!(sound.voices.is_empty());
    }

    #[test]
    fn a_cue_starts_over_instead_of_doubling() {
        let mut sound = Sound::new(true);
        sound.play(Cue::Icon(2));
        sound.play(Cue::Icon(2));
        assert_eq!(sound.voices.len(), 1);
        assert!(sound.is_muted());
    }

    #[test]
    fn options_passed_over_in_a_rush_share_a_tick() {
        let mut sound = Sound::new(false);
        let start = std::time::Instant::now();
        for after in [0, 10, 39, 40, 60, 90] {
            sound.pass_over_at(start + std::time::Duration::from_millis(after));
        }
        assert_eq!(sound.passed, 3);
    }
}
