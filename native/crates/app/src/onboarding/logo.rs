//! The wand and its star as paths, which unlike GPUI's images can turn and grow: the logo of the launch and the icons
//! to pick from.

use gpui::{App, BoxShadow, PathBuilder, Pixels, Point, Window, point, px};

use super::palette::{IconVariant, Palette, rgba};
use super::timeline::{LogoFrame, Rect};

/// The logo's drawing is 44 by 76.
pub const LOGO_ASPECT: f32 = 44. / 76.;
const LOGO_HEIGHT: f32 = 76.;
const STAR: &str = "M22 1 L25.5 8 L33 9 L27.5 14 L29 22 L22 18 L15 22 L16.5 14 L11 9 L18.5 8 Z";
const STAR_CENTER: [f32; 2] = [22., 12.];

/// `port/AppIcon.icon/Assets/wand.svg`, whose group is scaled into a 1024 square.
const ICON_STAR: &str = "M682 341 L704 299 A10 10 0 0 1 722 299 L738 345 L787 352.5 A10 10 0 0 1 791 370 L752 400 L759 449 A10 10 0 0 1 744 459 L703 432 L658 452.5 A10 10 0 0 1 645 441 L660 393 L626 358 A10 10 0 0 1 633 342 Z";
const ICON_WAND: &str = "M591 528 C599 502 618 487.5 642 491 L722 503 C743 506 755 527 751 550 L671 882 C665 904 648 917 627 915 L545 906 C520 903 504 880 510 852 Z";

/// Turns, scales and moves a drawing into place.
#[derive(Clone, Copy)]
struct Placement {
    /// The drawing's columns: where a step to the right and one down lead.
    right: [f32; 2],
    down: [f32; 2],
    origin: [f32; 2],
}

impl Placement {
    /// `scale` about `pivot`, turned by `degrees`, with the pivot at `at`.
    fn new(pivot: [f32; 2], scale: f32, degrees: f32, at: [f32; 2]) -> Self {
        let (sin, cos) = degrees.to_radians().sin_cos();
        let (right, down) = ([cos * scale, sin * scale], [-sin * scale, cos * scale]);
        let origin = [at[0] - right[0] * pivot[0] - down[0] * pivot[1], at[1] - right[1] * pivot[0] - down[1] * pivot[1]];
        Self { right, down, origin }
    }

    fn apply(&self, x: f32, y: f32) -> [f32; 2] {
        [self.origin[0] + self.right[0] * x + self.down[0] * y, self.origin[1] + self.right[1] * x + self.down[1] * y]
    }

    fn point(&self, x: f32, y: f32) -> Point<Pixels> {
        let [x, y] = self.apply(x, y);
        point(px(x), px(y))
    }

    fn scale(&self) -> f32 {
        self.right[0].hypot(self.right[1])
    }
}

/// The absolute `M`, `L`, `C`, `A` and `Z` commands of an SVG path, each with its letter.
fn svg_path(data: &str, placement: Placement) -> PathBuilder {
    let mut builder = PathBuilder::fill();
    let commands = data.split_inclusive(|c: char| c.is_ascii_alphabetic()).map(|part| part.trim_end_matches(|c: char| c.is_ascii_alphabetic()));
    let letters = data.chars().filter(char::is_ascii_alphabetic);
    // `split_inclusive` ends each part with the next command's letter: the numbers of a command follow it by one.
    for (letter, numbers) in letters.zip(commands.skip(1).chain([""])) {
        let numbers: Vec<f32> = numbers.split([' ', ',']).filter_map(|number| number.parse().ok()).collect();
        match (letter, numbers.as_slice()) {
            ('M', &[x, y]) => builder.move_to(placement.point(x, y)),
            ('L', &[x, y]) => builder.line_to(placement.point(x, y)),
            ('C', &[ax, ay, bx, by, x, y]) => builder.cubic_bezier_to(placement.point(x, y), placement.point(ax, ay), placement.point(bx, by)),
            ('A', &[radius, _, _, large, sweep, x, y]) => {
                let radius = px(radius * placement.scale());
                builder.arc_to(point(radius, radius), px(0.), large != 0., sweep != 0., placement.point(x, y));
            }
            _ => builder.close(),
        }
    }
    builder
}

/// A rectangle with corners of `radius`, as a path that can be turned.
fn rounded_rect(x: f32, y: f32, width: f32, height: f32, radius: f32, placement: Placement) -> PathBuilder {
    let radius = radius.min(width / 2.).min(height / 2.);
    let arc = point(px(radius * placement.scale()), px(radius * placement.scale()));
    let mut builder = PathBuilder::fill();
    builder.move_to(placement.point(x + radius, y));
    for (line, corner) in [
        ((x + width - radius, y), (x + width, y + radius)),
        ((x + width, y + height - radius), (x + width - radius, y + height)),
        ((x + radius, y + height), (x, y + height - radius)),
        ((x, y + radius), (x + radius, y)),
    ] {
        builder.line_to(placement.point(line.0, line.1));
        builder.arc_to(arc, px(0.), false, true, placement.point(corner.0, corner.1));
    }
    builder.close();
    builder
}

fn fill(builder: PathBuilder, color: impl Into<gpui::Background>, window: &mut Window) {
    // A shape scaled down to nothing has no path.
    if let Ok(path) = builder.build() {
        window.paint_path(path, color);
    }
}

fn light_around(at: [f32; 2], radius: f32, blur: f32, color: gpui::Rgba, window: &mut Window) {
    let bounds = gpui::Bounds { origin: point(px(at[0] - radius), px(at[1] - radius)), size: gpui::size(px(radius * 2.), px(radius * 2.)) };
    let shadow = BoxShadow { color: color.into(), offset: point(px(0.), px(0.)), blur_radius: px(blur), spread_radius: px(0.), inset: false };
    window.paint_drop_shadows(bounds, gpui::Corners::all(px(radius)), &[shadow]);
}

/// Paints the logo for `frame`, whose place is `place` in a window of `window_height`.
pub fn paint_logo(place: Rect, window_height: f32, frame: &LogoFrame, palette: &Palette, window: &mut Window) {
    let opacity = frame.opacity;
    if opacity <= 0. {
        return;
    }
    let [x, y] = place.center();
    let scale = place.height / LOGO_HEIGHT * frame.scale;
    let placement = Placement::new([22., 38.], scale, 13., [x, y + frame.drop * window_height]);
    let glow = if palette.is_light() { rgba([1., 1., 1.], 0.30 * opacity) } else { rgba([0.675, 1., 0.859], 0.17 * opacity) };
    let blur = 15. * scale;
    for part in [0.25, 0.75] {
        if frame.wand > part {
            light_around(placement.apply(22., 74. - 47. * part), 7. * scale, blur, glow, window);
        }
    }
    let color = rgba(palette.text, opacity);
    let height = 47. * frame.wand;
    if height > 0.5 {
        fill(rounded_rect(13., 74. - height, 18., height, 5., placement), color, window);
    }
    if frame.star_opacity > 0. && frame.star_scale > 0.01 {
        let center = placement.apply(STAR_CENTER[0], STAR_CENTER[1]);
        let shine = 1. + 2. * (frame.star_scale - 1.).max(0.);
        light_around(center, 9. * scale, blur, rgba([glow.r, glow.g, glow.b], (glow.a * 1.5 * shine * frame.star_opacity).min(1.)), window);
        let star = Placement::new(STAR_CENTER, scale * frame.star_scale, 13. + frame.star_degrees, center);
        fill(svg_path(STAR, star), rgba(palette.text, opacity * frame.star_opacity), window);
    }
}

/// Paints the app icon `icon` in `place`, turned by `degrees` about its center.
pub fn paint_icon(place: Rect, degrees: f32, icon: IconVariant, window: &mut Window, _cx: &mut App) {
    let side = place.width;
    let center = place.center();
    let placement = Placement::new([512., 512.], side / 1024., degrees, center);
    let shadow = BoxShadow { color: rgba([0., 0.03, 0.05], 0.34).into(), offset: point(px(0.), px(side * 0.09)), blur_radius: px(side * 0.13), spread_radius: px(-side * 0.04), inset: false };
    let bounds = gpui::Bounds { origin: point(px(place.x), px(place.y)), size: gpui::size(px(side), px(side)) };
    window.paint_drop_shadows(bounds, gpui::Corners::all(px(side * 0.23)), &[shadow]);
    let color = icon.background();
    let shade = |amount: f32| {
        let toward = if amount > 0. { 1. } else { 0. };
        rgba(color.map(|c| c + (toward - c) * amount.abs()), 1.)
    };
    let gradient = |top: f32, bottom: f32| gpui::linear_gradient(180. + degrees, gpui::linear_color_stop(shade(top), 0.), gpui::linear_color_stop(shade(bottom), 1.));
    // A lit rim, then the face inside it.
    fill(rounded_rect(0., 0., 1024., 1024., 236., placement), gradient(0.42, -0.10), window);
    fill(rounded_rect(12., 12., 1000., 1000., 226., placement), gradient(0.10, -0.08), window);
    let group = 0.84418;
    let inner = Placement { right: placement.right.map(|c| c * group), down: placement.down.map(|c| c * group), origin: placement.apply(-20. * group, -19.5 * group) };
    let foreground = rgba(icon.foreground(), 1.);
    for shape in [ICON_WAND, ICON_STAR] {
        fill(svg_path(shape, inner), foreground, window);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bounds(builder: PathBuilder) -> [f32; 4] {
        let bounds = builder.build().unwrap().bounds();
        [bounds.origin.x, bounds.origin.y, bounds.right(), bounds.bottom()].map(|edge| f32::from(edge).round())
    }

    #[test]
    fn paths_land_where_their_placement_puts_them() {
        let still = Placement::new([0., 0.], 1., 0., [0., 0.]);
        assert_eq!(bounds(svg_path(STAR, still)), [11., 1., 33., 22.]);
        assert_eq!(bounds(svg_path(STAR, Placement::new(STAR_CENTER, 2., 0., [100., 100.]))), [78., 78., 122., 120.]);
        assert_eq!(bounds(rounded_rect(0., 0., 10., 20., 3., Placement::new([0., 0.], 1., 90., [20., 0.]))), [0., 0., 20., 10.]);
    }

    #[test]
    fn the_icon_s_shapes_are_read_whole() {
        let still = Placement::new([0., 0.], 1., 0., [0., 0.]);
        let [left, top, right, bottom] = bounds(svg_path(ICON_STAR, still));
        assert!((620. ..630.).contains(&left) && (290. ..300.).contains(&top) && (785. ..800.).contains(&right) && (450. ..465.).contains(&bottom), "{left} {top} {right} {bottom}");
        let [_, top, _, bottom] = bounds(svg_path(ICON_WAND, still));
        assert!((488. ..493.).contains(&top) && (914. ..917.).contains(&bottom));
    }
}
