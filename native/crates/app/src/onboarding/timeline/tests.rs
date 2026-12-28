use super::*;

const MARKS: [f32; 11] = [0., 400., 620., 1380., 1650., 2450., 3330., 3800., 4450., 5500., 6320.];

fn viewport() -> Viewport {
    let config = IntroConfig::default();
    Viewport { width: 1512., height: 982., window: window_rect(Rect { x: 0., y: 38., width: 1512., height: 868. }, &config) }
}

fn sample(elapsed: f32) -> IntroFrame {
    sample_intro(elapsed, &viewport(), &IntroConfig::default())
}

fn values(frame: &IntroFrame) -> [f32; 14] {
    [frame.dim, frame.center[0], frame.center[1], frame.half_size[0], frame.half_size[1], frame.corner_radius, frame.softness, frame.brightness, frame.opacity, frame.rotation, frame.morph, frame.background, frame.shadow, 0.]
}

#[test]
fn every_moment_is_drawable() {
    let marks = MARKS.into_iter().chain((0..2000).map(|step| step as f32 * 4.));
    for elapsed in marks.chain([-100., f32::NAN, f32::INFINITY, 1e9]) {
        let frame = sample(elapsed);
        assert!(values(&frame).iter().all(|value| value.is_finite()), "{elapsed}: {frame:?}");
        assert!(frame.half_size.iter().all(|half| *half >= 1.) && frame.corner_radius >= 0. && frame.softness > 0., "{elapsed}: {frame:?}");
        for share in [frame.dim, frame.opacity, frame.morph, frame.background, frame.shadow] {
            assert!((0. ..=1.).contains(&share), "{elapsed}: {frame:?}");
        }
        let logo = sample_logo(elapsed);
        assert!([logo.drop, logo.scale, logo.opacity, logo.wand, logo.star_opacity, logo.star_scale, logo.star_degrees].iter().all(|value| value.is_finite()));
        assert!(logo.scale > 0. && logo.star_scale >= 0. && (0. ..=1.).contains(&logo.opacity));
    }
}

#[test]
fn the_marks_have_their_phases() {
    use IntroPhase::*;
    let phases = MARKS.map(|elapsed| sample(elapsed).phase);
    assert_eq!(phases, [Preparing, DimmingDesktop, DimmingDesktop, GlowIdle, GlowIdle, GlowIdle, GlowIdle, WindowReveal, WindowHandoff, WelcomeReveal, Finished]);
}

#[test]
fn the_desktop_dims_and_comes_back() {
    let dim = MARKS.map(|elapsed| sample(elapsed).dim);
    assert_eq!((dim[0], dim[1]), (0., 0.));
    assert!(dim[2] > 0. && dim[2] < dim[3]);
    assert!((dim[4] - 0.831).abs() < 0.001 && (dim[6] - 0.831).abs() < 0.001);
    assert!((dim[8] - 0.267).abs() < 0.001);
    assert_eq!(sample(4450. + UNDIM_MS).dim, 0.);
    assert_eq!(dim[10], 0.);
}

#[test]
fn the_glow_turns_without_stopping() {
    let turned: Vec<f32> = (0..=100).map(|step| sample_glow(0.2 + step as f32 * 0.0065).rotation_degrees).collect();
    assert!(turned.windows(2).all(|pair| pair[1] - pair[0] > 0.5), "{turned:?}");
    for key in GLOW_KEYFRAMES {
        let glow = sample_glow(key.time);
        assert!((glow.rotation_degrees - key.rotation_degrees).abs() < 0.01 && (glow.scale_y - key.scale_y).abs() < 0.001);
    }
    let rotation: Vec<f32> = (0..=1112).map(|step| sample(step as f32 * 4.).rotation).collect();
    assert!(rotation.windows(2).all(|pair| pair[1] >= pair[0] - 1e-4), "the light never turns back");
}

#[test]
fn the_shape_stays_while_it_becomes_the_window() {
    for step in 0..=307 {
        assert!(sample(1380. + step as f32 * 10.).opacity > 0.999);
    }
    let mut before = sample(3337.);
    for step in 1..=1115 {
        let frame = sample(3337. + step as f32);
        assert!(frame.half_size[0] >= before.half_size[0] - 0.05 && frame.morph >= before.morph);
        assert!((frame.half_size[0] - before.half_size[0]).abs() < 8., "no jump at {step}");
        assert!((frame.softness - before.softness).abs() < 2., "no jump at {step}");
        before = frame;
    }
}

#[test]
fn it_ends_as_the_window() {
    let viewport = viewport();
    for elapsed in [4450., 5500., 6320.] {
        let frame = sample(elapsed);
        assert_eq!(frame.center, viewport.window.center());
        assert_eq!(frame.half_size, [viewport.window.width / 2., viewport.window.height / 2.]);
        assert_eq!((frame.corner_radius, frame.softness, frame.brightness, frame.morph, frame.background, frame.shadow), (16., 1., 1., 1., 1., 1.));
    }
    assert_eq!(sample_logo(INTRO_END), LogoFrame::RESTING);
    assert_eq!(sample_rise(INTRO_END, BUTTON_AT, RISE_MS), (1., 0.));
}

#[test]
fn the_window_fits_every_display() {
    let config = IntroConfig::default();
    for (width, height) in [(1512., 868.), (3440., 1400.), (1080., 1880.), (800., 540.), (300., 200.), (6016., 3300.)] {
        let usable = Rect { x: 0., y: 30., width, height };
        let window = window_rect(usable, &config);
        assert!(window.width > 0. && window.x >= 0. && window.x + window.width <= width + 1., "{window:?}");
        assert!(window.y >= 30. && window.y + window.height <= height + 31., "{window:?}");
    }
}

#[test]
fn easings_start_and_end_where_they_should() {
    for easing in [reveal_easing, rise_easing, exit_easing, editor_easing] {
        assert_eq!((easing(-1.), easing(0.), easing(1.), easing(2.)), (0., 0., 1., 1.));
        let samples: Vec<f32> = (0..=100).map(|step| easing(step as f32 / 100.)).collect();
        assert!(samples.windows(2).all(|pair| pair[1] >= pair[0] - 1e-3));
    }
}
