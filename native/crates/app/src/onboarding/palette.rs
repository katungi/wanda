//! The five icons and the colors each gives the onboarding.

#[cfg(any(target_os = "macos", target_os = "ios"))]
use gpui::Aurora;
use gpui::{Rgba, SharedString};

use super::timeline::smoothstep;
use super::view::text;

type Color = [f32; 3];

const fn color(hex: u32) -> Color {
    [((hex >> 16) & 0xff) as f32 / 255., ((hex >> 8) & 0xff) as f32 / 255., (hex & 0xff) as f32 / 255.]
}

pub fn rgba([r, g, b]: Color, a: f32) -> Rgba {
    Rgba { r, g, b, a }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IconVariant {
    Jade,
    Midnight,
    Porcelain,
    Tangerine,
    Lavender,
}

impl IconVariant {
    pub const ALL: [IconVariant; 5] = [IconVariant::Jade, IconVariant::Midnight, IconVariant::Porcelain, IconVariant::Tangerine, IconVariant::Lavender];

    pub fn name(self) -> SharedString {
        match self {
            IconVariant::Jade => text("jade", "Jade"),
            IconVariant::Midnight => text("midnight", "Midnight"),
            IconVariant::Porcelain => text("porcelain", "Porcelain"),
            IconVariant::Tangerine => text("tangerine", "Tangerine"),
            IconVariant::Lavender => text("lavender", "Lavender"),
        }
    }

    /// The value of `window.appIcon`.
    pub fn setting(self) -> &'static str {
        match self {
            IconVariant::Jade => "default",
            IconVariant::Midnight => "midnight",
            IconVariant::Porcelain => "porcelain",
            IconVariant::Tangerine => "tangerine",
            IconVariant::Lavender => "lavender",
        }
    }

    pub fn of_setting(setting: &str) -> IconVariant {
        Self::ALL.into_iter().find(|icon| icon.setting() == setting).unwrap_or(IconVariant::Jade)
    }

    pub fn background(self) -> Color {
        color(match self {
            IconVariant::Jade => 0x0ABA91,
            IconVariant::Midnight => 0x182138,
            IconVariant::Porcelain => 0xF7F5EC,
            IconVariant::Tangerine => 0xFF7942,
            IconVariant::Lavender => 0xBEAFFF,
        })
    }

    pub fn foreground(self) -> Color {
        color(match self {
            IconVariant::Jade | IconVariant::Tangerine | IconVariant::Lavender => 0x0A0909,
            IconVariant::Midnight => 0xEFF3FF,
            IconVariant::Porcelain => 0x17201D,
        })
    }

    pub fn palette(self) -> Palette {
        let dark = Palette {
            base: color(0x030C14),
            body: color(0x058B73),
            light: color(0x816C4A),
            text: color(0xF7FFF9),
            muted: color(0xE0F5ED),
            button: color(0xF7FFF9),
            button_text: color(0x06221B),
        };
        match self {
            IconVariant::Jade => dark,
            IconVariant::Midnight => Palette { base: color(0x040714), body: color(0x264296), light: color(0x5A66A0), muted: color(0xDCE4FA), button_text: color(0x0E1630), ..dark },
            IconVariant::Porcelain => Palette {
                base: color(0xD6D0C2),
                body: color(0x16181C),
                light: color(0x1E1E1E),
                text: color(0x1C1A16),
                muted: color(0x3E3A32),
                button: color(0x1F1D19),
                button_text: color(0xF9F7F0),
            },
            IconVariant::Tangerine => Palette { base: color(0x160703), body: color(0xBE4616), light: color(0x8C5A32), muted: color(0xFBE6DA), button_text: color(0x2C1005), ..dark },
            IconVariant::Lavender => Palette { base: color(0x0E091E), body: color(0x7058BE), light: color(0x78698C), muted: color(0xE9E3FB), button_text: color(0x1D1340), ..dark },
        }
    }
}

/// What the background is made of and what stays readable on it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Palette {
    pub base: Color,
    pub body: Color,
    pub light: Color,
    pub text: Color,
    pub muted: Color,
    pub button: Color,
    pub button_text: Color,
}

impl Palette {
    pub fn mix(&self, to: &Palette, t: f32) -> Palette {
        let t = smoothstep(t);
        // Unlike `lerp`, exactly `b` at the end.
        let mix = |a: Color, b: Color| std::array::from_fn(|i| a[i] * (1. - t) + b[i] * t);
        Palette {
            base: mix(self.base, to.base),
            body: mix(self.body, to.body),
            light: mix(self.light, to.light),
            text: mix(self.text, to.text),
            muted: mix(self.muted, to.muted),
            button: mix(self.button, to.button),
            button_text: mix(self.button_text, to.button_text),
        }
    }

    pub fn is_light(&self) -> bool {
        self.base.iter().sum::<f32>() > 1.5
    }

    #[cfg(any(target_os = "macos", target_os = "ios"))]
    /// The glow and the background in these colors; where it is and what it looks like is up to the caller.
    pub fn aurora(&self) -> Aurora {
        let channel = |[r, g, b]: Color, w: f32| [r, g, b, w];
        Aurora {
            opacity: 1.,
            brightness: 1.,
            softness: 1.,
            morph: 1.,
            grain: 14. / 255.,
            motes: 1.,
            dim_color: [0., 3. / 255., 11. / 255., 0.],
            base: channel(self.base, 1.),
            body: channel(self.body, 0.),
            light: channel(self.light, 0.),
            glow: [[0., 0.5, 0.36, 1.], [0., 0.74, 0.53, 1.], [0.41, 1., 0.77, 1.], [0.83, 1., 0.85, 1.]],
            ..Aurora::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn luminance(color: Color) -> f32 {
        let linear = color.map(|c| if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) });
        0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    }

    fn contrast(a: Color, b: Color) -> f32 {
        let (a, b) = (luminance(a), luminance(b));
        (a.max(b) + 0.05) / (a.min(b) + 0.05)
    }

    #[test]
    fn words_stay_readable_on_every_palette() {
        for icon in IconVariant::ALL {
            let palette = icon.palette();
            // Where the soft bands are at half strength, as behind most of the text.
            let behind = std::array::from_fn(|i| (palette.base[i] + palette.body[i] * 0.5).min(1.));
            assert!(contrast(palette.text, behind) >= 4.5, "{icon:?} headline {}", contrast(palette.text, behind));
            assert!(contrast(palette.muted, behind) >= 4.5, "{icon:?} text {}", contrast(palette.muted, behind));
            assert!(contrast(palette.button, palette.button_text) >= 7., "{icon:?} button");
            assert!(contrast(icon.background(), icon.foreground()) >= 4.5, "{icon:?} icon");
        }
    }

    #[test]
    fn a_change_starts_and_ends_at_the_palettes() {
        let (from, to) = (IconVariant::Jade.palette(), IconVariant::Porcelain.palette());
        assert_eq!(from.mix(&to, 0.), from);
        assert_eq!(from.mix(&to, 1.), to);
    }

    #[test]
    fn settings_name_the_icons() {
        for icon in IconVariant::ALL {
            assert_eq!(IconVariant::of_setting(icon.setting()), icon);
        }
        assert_eq!(IconVariant::of_setting("bars"), IconVariant::Jade);
    }
}
