use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use gpui::{Entity, Keystroke, TestAppContext, VisualTestContext};
use serde_json::json;

use super::*;
use crate::host_sync::HostSync;
use crate::languages::Languages;

fn asked(flags: &'static [&'static str]) -> impl Fn(&str) -> bool {
    move |flag| flags.contains(&flag)
}

#[test]
fn only_the_first_ordinary_launch_shows_the_onboarding_unasked() {
    let full = Request { kind: Kind::Full, speed: 1. };
    assert_eq!(Request::at_launch(asked(&[]), true, false), Some(full));
    assert_eq!(Request::at_launch(asked(&[]), true, true), None, "once is enough");
    assert_eq!(Request::at_launch(asked(&[]), false, false), None, "the user came for a file, a folder or a link");
    assert_eq!(Request::at_launch(asked(&["skip-welcome"]), true, false), None);
}

#[test]
fn a_flag_shows_it_again() {
    let request = |flags| Request::at_launch(asked(flags), false, true);
    assert_eq!(request(&["onboarding"]), Some(Request { kind: Kind::Full, speed: 1. }));
    assert_eq!(request(&["onboarding-intro"]), Some(Request { kind: Kind::IntroOnly, speed: 1. }));
    assert_eq!(request(&["onboarding-slow-motion"]), Some(Request { kind: Kind::Full, speed: SLOW_MOTION }));
    assert_eq!(request(&["onboarding-intro", "onboarding-slow-motion"]), Some(Request { kind: Kind::IntroOnly, speed: SLOW_MOTION }));
}

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A workbench with the onboarding of `kind` over it.
fn onboarded(kind: Kind, reduces_motion: bool, cx: &mut TestAppContext) -> (TempDir, Entity<Workbench>, Entity<Onboarding>, &mut VisualTestContext) {
    static MADE: AtomicU32 = AtomicU32::new(0);
    let dir = TempDir(std::env::temp_dir().join(format!("wanda-onboarding-{}-{}", std::process::id(), MADE.fetch_add(1, Ordering::Relaxed))));
    let user = dir.0.join("User");
    std::fs::create_dir_all(&user).unwrap();
    std::fs::write(user.join("settings.json"), json!({ "workbench.reduceMotion": if reduces_motion { "on" } else { "off" } }).to_string()).unwrap();
    let app_root = Path::new(env!("VSCODE_SRC")).to_path_buf();
    let themes = exthost::scan::scan_extension(&app_root.join("extensions/theme-defaults"), true).unwrap();
    let theme = crate::theme::load_theme(&[themes], "Dark Modern").unwrap();
    let settings = Arc::new(Mutex::new(config::service::Settings::load(config::registry::Registry::with_extensions(&[]), user, None)));
    let mut profiles = crate::user_data_profile::UserDataProfilesService::load(&dir.0, &dir.0.join("extensions"));
    let profile = profiles.resolve(None, None, false, false);
    cx.update(|cx| cx.set_global(profiles));
    let (workbench, cx) = cx.add_window_view(|_, cx| {
        let mut workbench = Workbench::new(theme, app_root.clone(), None, Languages::new(&[]), settings, HostSync::new(std::sync::mpsc::channel().0), cx);
        workbench.set_user_data_profiles(profile, cx);
        workbench
    });
    workbench.update_in(cx, |workbench, window, cx| workbench.start_onboarding(Request { kind, speed: 1. }, window, cx));
    cx.run_until_parked();
    let onboarding = workbench.read_with(cx, |workbench, _| workbench.onboarding_for_tests().unwrap());
    (dir, workbench, onboarding, cx)
}

/// Lets the clock stand at `at` for a frame.
fn at(onboarding: &Entity<Onboarding>, at: f32, cx: &mut VisualTestContext) {
    onboarding.update_in(cx, |onboarding, window, cx| {
        onboarding.clock.pause();
        onboarding.clock.seek(at);
        onboarding.follow_clock(window, cx);
        cx.notify();
    });
    cx.run_until_parked();
}

fn press(onboarding: &Entity<Onboarding>, key: &'static str, cx: &mut VisualTestContext) {
    let key = Keystroke::parse(key).unwrap();
    onboarding.update_in(cx, |onboarding, window, cx| onboarding.key(&key, window, cx));
    cx.run_until_parked();
}

fn is_completed(workbench: &Entity<Workbench>, cx: &mut VisualTestContext) -> bool {
    workbench.read_with(cx, |workbench, _| workbench.shared_storage.lock().unwrap().get(COMPLETED_KEY) == Some("true"))
}

#[gpui::test]
fn escape_ends_the_launch_in_every_phase(cx: &mut TestAppContext) {
    let (_dir, _workbench, onboarding, cx) = onboarded(Kind::Full, false, cx);
    for moment in [0., 300., 900., 1800., 2600., 3500., timeline::BUTTON_AT - 1.] {
        onboarding.update(cx, |onboarding, _| onboarding.navigation = Navigation::new());
        at(&onboarding, moment, cx);
        press(&onboarding, "escape", cx);
        onboarding.update_in(cx, |onboarding, window, cx| {
            onboarding.follow_clock(window, cx);
            assert!(!onboarding.has_overlay(), "{moment}");
            assert_eq!(onboarding.step(), Step::Welcome, "{moment}");
            assert!(onboarding.clock.now() >= INTRO_END && onboarding.clock.is_running(), "{moment}");
        });
    }
}

#[gpui::test]
fn reduced_motion_starts_with_the_welcome(cx: &mut TestAppContext) {
    let (_dir, _workbench, onboarding, cx) = onboarded(Kind::Full, true, cx);
    onboarding.update_in(cx, |onboarding, window, cx| {
        assert!(onboarding.reduces_motion);
        onboarding.follow_clock(window, cx);
        assert_eq!(onboarding.step(), Step::Welcome);
    });
}

#[gpui::test]
fn skipping_gives_the_workbench_back_for_good(cx: &mut TestAppContext) {
    let (_dir, workbench, onboarding, cx) = onboarded(Kind::Full, false, cx);
    at(&onboarding, INTRO_END, cx);
    assert!(!is_completed(&workbench, cx));
    onboarding.update_in(cx, |onboarding, window, cx| {
        assert!(onboarding.covers());
        onboarding.activate("skip", window, cx);
        assert!(!onboarding.covers(), "the workbench shows beneath");
    });
    cx.run_until_parked();
    assert!(is_completed(&workbench, cx));
    at(&onboarding, INTRO_END + INTRO_ONLY_FADE_MS + 1., cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.onboarding_for_tests().is_none()));
}

#[gpui::test]
fn enter_walks_through_every_step_into_the_workbench(cx: &mut TestAppContext) {
    let (_dir, workbench, onboarding, cx) = onboarded(Kind::Full, false, cx);
    let mut now = INTRO_END;
    at(&onboarding, now, cx);
    // Nothing on the machine that runs the tests is to be imported.
    onboarding.update(cx, |onboarding, _| onboarding.import = import::Import::new());
    for step in [Step::IconSelection, Step::SettingsImport, Step::AgentSelection, Step::Appearance, Step::EditorReveal] {
        press(&onboarding, "enter", cx);
        assert_eq!(onboarding.read_with(cx, |onboarding, _| onboarding.step()), step);
        now += 2000.;
        if step != Step::EditorReveal {
            at(&onboarding, now, cx);
        }
    }
    assert!(is_completed(&workbench, cx), "a crash in the reveal does not bring the steps back");
    assert!(!onboarding.read_with(cx, |onboarding, _| onboarding.covers()));
    at(&onboarding, now + 5000., cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.onboarding_for_tests().is_none()));
}

#[gpui::test]
fn the_replayed_launch_leaves_by_itself_and_completes_nothing(cx: &mut TestAppContext) {
    let (_dir, workbench, onboarding, cx) = onboarded(Kind::IntroOnly, false, cx);
    at(&onboarding, INTRO_END + INTRO_ONLY_REST_MS, cx);
    at(&onboarding, INTRO_END + INTRO_ONLY_REST_MS + INTRO_ONLY_FADE_MS + 1., cx);
    assert!(workbench.read_with(cx, |workbench, _| workbench.onboarding_for_tests().is_none()));
    assert!(!is_completed(&workbench, cx));
}

#[gpui::test]
fn the_look_is_written_as_it_is_chosen(cx: &mut TestAppContext) {
    let (_dir, workbench, onboarding, cx) = onboarded(Kind::Full, false, cx);
    at(&onboarding, INTRO_END, cx);
    onboarding.update_in(cx, |onboarding, window, cx| {
        for id in ["look-right", "look-system", "icon-1"] {
            onboarding.activate(id, window, cx);
        }
    });
    workbench.read_with(cx, |workbench, _| {
        assert_eq!(workbench.setting("workbench.sideBar.location"), json!("right"));
        assert_eq!(workbench.setting("window.autoDetectColorScheme"), json!(true));
        assert_eq!(workbench.setting("window.appIcon"), json!(IconVariant::ALL[1].setting()));
    });
}

#[gpui::test]
fn the_star_sounds_once_and_only_in_the_launch(cx: &mut TestAppContext) {
    let (_dir, _workbench, onboarding, cx) = onboarded(Kind::Full, false, cx);
    let sounds = |cx: &mut VisualTestContext| onboarding.read_with(cx, |onboarding, _| onboarding.sound.is_playing(Cue::StarRings));
    onboarding.update(cx, |onboarding, _| (onboarding.star_rang, onboarding.sound) = (false, Sound::new(false)));
    at(&onboarding, STAR_RINGS_AT - 1., cx);
    assert!(!sounds(cx));
    at(&onboarding, STAR_RINGS_AT, cx);
    assert!(sounds(cx));
    onboarding.update(cx, |onboarding, _| (onboarding.star_rang, onboarding.sound) = (false, Sound::new(false)));
    at(&onboarding, INTRO_END, cx);
    assert!(!sounds(cx), "the launch was skipped");
}

#[gpui::test]
fn the_rings_bring_an_icons_colors_unless_motion_is_reduced(cx: &mut TestAppContext) {
    for reduces_motion in [false, true] {
        let (_dir, _workbench, onboarding, cx) = onboarded(Kind::Full, reduces_motion, cx);
        at(&onboarding, INTRO_END, cx);
        onboarding.update_in(cx, |onboarding, window, cx| {
            let before = onboarding.palette(INTRO_END);
            onboarding.activate("icon-3", window, cx);
            let chosen = IconVariant::ALL[3].palette();
            assert_eq!(onboarding.palette(INTRO_END), if reduces_motion { chosen } else { before });
            assert_eq!(onboarding.palette(INTRO_END + REPAINT_FLIP_MS), chosen);
            assert_eq!(onboarding.repainting(INTRO_END).is_some(), !reduces_motion);
            assert!(onboarding.repainting(INTRO_END + REPAINT_MS).is_none());
        });
    }
}

#[gpui::test]
fn the_welcome_is_silent_and_options_click(cx: &mut TestAppContext) {
    let (_dir, _workbench, onboarding, cx) = onboarded(Kind::Full, false, cx);
    at(&onboarding, INTRO_END, cx);
    onboarding.update_in(cx, |onboarding, window, cx| {
        assert!(![Cue::StarRings, Cue::Advance, Cue::Press].iter().any(|cue| onboarding.sound.is_playing(*cue)));
        onboarding.go(Step::AgentSelection, Direction::Forward, cx);
        assert!(onboarding.sound.is_playing(Cue::Advance));
        onboarding.activate("agent-claude", window, cx);
        assert!(onboarding.sound.is_playing(Cue::Press) && !onboarding.sound.is_playing(Cue::Release));
        onboarding.activate("agent-claude", window, cx);
        assert!(onboarding.sound.is_playing(Cue::Release));
    });
}
