//! The onboarding's sounds, which `port/tools/generate/onboarding-sounds.mjs` renders from ruido's cues: one as the
//! logo's star lands, then a short one for each thing the user does. Heard on macOS; elsewhere the onboarding is silent.

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Cue {
    StarRings,
    Advance,
    Back,
    /// An option chosen.
    Press,
    /// An option given up.
    Release,
    Done,
    Reveal,
}

/// How loud all of them are, from 0 to 1. The cues are already balanced against each other.
#[cfg(all(target_os = "macos", not(test)))]
const VOLUME: f32 = 0.6;

#[cfg(all(target_os = "macos", not(test)))]
fn media(cue: Cue) -> &'static [u8] {
    match cue {
        Cue::StarRings => include_bytes!("media/star.wav"),
        Cue::Advance => include_bytes!("media/advance.wav"),
        Cue::Back => include_bytes!("media/back.wav"),
        Cue::Press => include_bytes!("media/press.wav"),
        Cue::Release => include_bytes!("media/release.wav"),
        Cue::Done => include_bytes!("media/done.wav"),
        Cue::Reveal => include_bytes!("media/reveal.wav"),
    }
}

/// The last sound of one cue.
struct Voice {
    cue: Cue,
    #[cfg(all(target_os = "macos", not(test)))]
    sound: objc2::rc::Retained<objc2_app_kit::NSSound>,
}

impl Voice {
    fn set_muted(&self, _muted: bool) {
        #[cfg(all(target_os = "macos", not(test)))]
        self.sound.setVolume(if _muted { 0. } else { VOLUME });
    }
}

/// Plays the cues. Muted ones play silently, so that unmuting joins them where they are.
pub struct Sound {
    voices: Vec<Voice>,
    muted: bool,
}

impl Sound {
    pub fn new(muted: bool) -> Self {
        Self { voices: Vec::new(), muted }
    }

    pub fn is_muted(&self) -> bool {
        self.muted
    }

    pub fn set_muted(&mut self, muted: bool) {
        self.muted = muted;
        self.voices.iter().for_each(|voice| voice.set_muted(muted));
    }

    pub fn play(&mut self, cue: Cue) {
        self.stop(cue);
        #[cfg(all(target_os = "macos", not(test)))]
        let sound = {
            use objc2::AllocAnyThread;
            let data = objc2_foundation::NSData::with_bytes(media(cue));
            let Some(sound) = objc2_app_kit::NSSound::initWithData(objc2_app_kit::NSSound::alloc(), &data) else { return };
            sound
        };
        let voice = Voice {
            cue,
            #[cfg(all(target_os = "macos", not(test)))]
            sound,
        };
        voice.set_muted(self.muted);
        #[cfg(all(target_os = "macos", not(test)))]
        voice.sound.play();
        self.voices.push(voice);
    }

    /// The sound of an option that was chosen or given up.
    pub fn switch(&mut self, on: bool) {
        self.play(if on { Cue::Press } else { Cue::Release });
    }

    fn stop(&mut self, cue: Cue) {
        self.voices.retain(|voice| {
            #[cfg(all(target_os = "macos", not(test)))]
            if voice.cue == cue {
                voice.sound.stop();
            }
            voice.cue != cue
        });
    }

    #[cfg(test)]
    pub fn is_playing(&self, cue: Cue) -> bool {
        self.voices.iter().any(|voice| voice.cue == cue)
    }
}

impl Drop for Sound {
    fn drop(&mut self) {
        #[cfg(all(target_os = "macos", not(test)))]
        for voice in self.voices.drain(..) {
            // AppKit silences a sound that is released; these few short ones stay until the process ends.
            std::mem::forget(voice.sound);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cue_starts_over_instead_of_doubling() {
        let mut sound = Sound::new(true);
        sound.play(Cue::Press);
        sound.play(Cue::Release);
        sound.play(Cue::Press);
        assert_eq!(sound.voices.len(), 2);
        assert!(sound.is_muted());
    }
}
