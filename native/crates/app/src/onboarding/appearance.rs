//! "Make it yours.": a small editor in the workbench's own theme and font, the few things to set on it, and how it
//! grows into the workbench.

use std::cell::Cell;
use std::rc::Rc;

use gpui::{AnyElement, Bounds, Context, Div, Entity, FontWeight, Hsla, Pixels, Rgba, SharedString, WeakEntity, Window, canvas, div, prelude::*, px};
use serde_json::{Value, json};

use super::palette::rgba;
use super::sound::Cue;
use super::state::Step;
use super::timeline::{EDITOR_REVEAL_MS, STEP_EXIT_MS, editor_easing, lerp, progress, smoothstep};
use super::view::{page, risen, text};
use super::{Onboarding, REVEAL_FADE_MS, REVEAL_REST_MS, Touch};
use crate::theme::ThemeKind;
use crate::workbench::Workbench;

const AGENT_VIEW: &str = "workbench.view.extension.wanda-agent";
const PANEL_RADIUS: f32 = 16.;

/// Fonts for code that come with a system or are widely installed.
const FONTS: [&str; 12] = ["SF Mono", "Menlo", "JetBrains Mono", "Fira Code", "Cascadia Code", "Geist Mono", "IBM Plex Mono", "Source Code Pro", "Hack", "Monaco", "Consolas", "DejaVu Sans Mono"];
const SHOWN_FONTS: usize = 5;

/// The sample, as the pieces of each line with the scope a TypeScript grammar gives them.
const SAMPLE: [&[(&str, &str)]; 9] = [
    &[("import", "keyword.control.import.ts"), (" { ", "punctuation.definition.block.ts"), ("createApp", "variable.other.readwrite.alias.ts"), (" } ", "punctuation.definition.block.ts"), ("from", "keyword.control.from.ts"), (" ", ""), ("\"./app\"", "string.quoted.double.ts")],
    &[],
    &[("const", "storage.type.ts"), (" ", ""), ("editor", "variable.other.constant.ts"), (" = ", "keyword.operator.assignment.ts"), ("\"Wanda\"", "string.quoted.double.ts")],
    &[("const", "storage.type.ts"), (" ", ""), ("app", "variable.other.constant.ts"), (" = ", "keyword.operator.assignment.ts"), ("createApp", "entity.name.function.ts"), ("({", "punctuation.definition.block.ts")],
    &[("  ", ""), ("editor", "variable.other.readwrite.ts"), (",", "punctuation.separator.comma.ts")],
    &[("  ", ""), ("theme", "meta.object-literal.key.ts"), (":", "punctuation.separator.key-value.ts"), (" ", ""), ("\"jade\"", "string.quoted.double.ts"), (",", "punctuation.separator.comma.ts")],
    &[("})", "punctuation.definition.block.ts")],
    &[],
    &[("app", "variable.other.object.ts"), (".", "punctuation.accessor.ts"), ("start", "entity.name.function.ts"), ("()", "meta.brace.round.ts")],
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Scheme {
    Light,
    Dark,
    System,
}

pub struct Appearance {
    scheme: Scheme,
    /// The user's own theme of each kind, imported or set before, which a way back to the kind restores.
    own: [Option<String>; 2],
    font: String,
    fonts: Vec<String>,
    explorer_left: bool,
    agent_at_side: bool,
    agent_touched: bool,
    /// Where the small editor was drawn last, from where it grows.
    place: Rc<Cell<Option<Bounds<Pixels>>>>,
}

fn is_dark(kind: ThemeKind) -> bool {
    matches!(kind, ThemeKind::Dark | ThemeKind::HighContrastDark)
}

/// The first family of a CSS font list.
fn first_family(list: &str) -> String {
    list.split(',').next().unwrap_or_default().trim().trim_matches(['"', '\'']).to_owned()
}

/// The fonts to offer: the one in use, then the known ones that are installed.
fn offered_fonts(current: &str, installed: &[String]) -> Vec<String> {
    let known = FONTS.iter().filter(|font| installed.iter().any(|other| other == *font)).map(|font| (*font).to_owned());
    let mut fonts: Vec<String> = Some(current.to_owned()).filter(|font| !font.is_empty()).into_iter().chain(known.filter(|font| font != current)).collect();
    fonts.truncate(SHOWN_FONTS);
    fonts
}

impl Appearance {
    pub fn new(workbench: &Workbench) -> Self {
        let mut appearance = Self { scheme: Scheme::Dark, own: [None, None], font: String::new(), fonts: Vec::new(), explorer_left: true, agent_at_side: true, agent_touched: false, place: Rc::default() };
        appearance.read(workbench);
        appearance
    }

    /// Starts from what the settings say.
    fn read(&mut self, workbench: &Workbench) {
        let dark = is_dark(workbench.theme.kind);
        self.scheme = match (workbench.setting("window.autoDetectColorScheme") == json!(true), dark) {
            (true, _) => Scheme::System,
            (false, true) => Scheme::Dark,
            (false, false) => Scheme::Light,
        };
        self.own[usize::from(dark)] = Some(workbench.theme.settings_id.clone());
        self.font = first_family(workbench.setting("editor.fontFamily").as_str().unwrap_or_default());
        self.fonts.clear();
        self.explorer_left = workbench.setting("workbench.sideBar.location") != json!("right");
        self.agent_at_side = workbench.is_in_auxiliary_bar(AGENT_VIEW);
    }

    /// Reads the settings again after an import changed them.
    pub fn take_settings(&mut self, workbench: WeakEntity<Workbench>, cx: &mut Context<Onboarding>) {
        if let Some(workbench) = workbench.upgrade() {
            self.read(workbench.read(cx));
        }
    }

    pub fn is_moving(&self, _now: f32) -> bool {
        false
    }
}

/// What the reveal looks like at one moment.
pub struct Reveal {
    pub background_gone: f32,
    /// The small editor's way to the whole window.
    grown: f32,
    editor_gone: f32,
}

/// The colors and the shape of the small editor.
struct Look {
    workbench: Entity<Workbench>,
    font: SharedString,
    explorer_left: bool,
    agent_at_side: bool,
    agent: SharedString,
    /// 0 is the small editor, 1 has the measures of the workbench.
    grown: f32,
}

impl Onboarding {
    /// The time the grown editor takes, with `reduces_motion` none.
    pub(super) fn grow_ms(&self) -> f32 {
        if self.reduces_motion { 1. } else { EDITOR_REVEAL_MS }
    }

    pub(super) fn reveal(&self, now: f32) -> Reveal {
        if self.step() != Step::EditorReveal {
            let gone = if self.step() == Step::Completed { 1. } else { 0. };
            return Reveal { background_gone: gone, grown: gone, editor_gone: gone };
        }
        let starts = self.navigation.changed_at() + STEP_EXIT_MS;
        let t = progress(now, starts, self.grow_ms());
        let rests = starts + self.grow_ms() + REVEAL_REST_MS;
        Reveal { background_gone: smoothstep((t - 0.55) / 0.45), grown: editor_easing(t), editor_gone: smoothstep(progress(now, rests, REVEAL_FADE_MS)) }
    }

    pub(super) fn activate_look(&mut self, id: &str, cx: &mut Context<Self>) {
        self.sound.play(Cue::Select);
        match id {
            "light" => self.set_scheme(Scheme::Light, cx),
            "dark" => self.set_scheme(Scheme::Dark, cx),
            "system" => self.set_scheme(Scheme::System, cx),
            "left" | "right" => {
                self.appearance.explorer_left = id == "left";
                self.set("workbench.sideBar.location", json!(id), cx);
            }
            "side" | "bottom" => {
                self.appearance.agent_at_side = id == "side";
                self.appearance.agent_touched = true;
            }
            _ => {
                if let Some(font) = id.strip_prefix("font-").and_then(|index| self.appearance.fonts.get(index.parse::<usize>().ok()?)).cloned() {
                    self.set("editor.fontFamily", json!(font), cx);
                    self.appearance.font = font;
                }
            }
        }
    }

    fn set(&self, key: &str, value: Value, cx: &mut Context<Self>) {
        let _ = self.workbench.update(cx, |workbench, cx| workbench.set_onboarding_setting(key, value, cx));
    }

    fn set_scheme(&mut self, scheme: Scheme, cx: &mut Context<Self>) {
        self.appearance.scheme = scheme;
        let own = self.appearance.own.clone();
        let _ = self.workbench.update(cx, |workbench, cx| {
            workbench.set_onboarding_setting("window.autoDetectColorScheme", json!(scheme == Scheme::System), cx);
            let preferred = ["workbench.preferredLightColorTheme", "workbench.preferredDarkColorTheme"];
            let theme = |dark: bool| own[usize::from(dark)].clone().map_or_else(|| workbench.setting(preferred[usize::from(dark)]), Value::String);
            let themes = [theme(false), theme(true)];
            match scheme {
                Scheme::Light | Scheme::Dark => workbench.set_onboarding_setting("workbench.colorTheme", themes[usize::from(scheme == Scheme::Dark)].clone(), cx),
                Scheme::System => {
                    for (key, theme) in preferred.into_iter().zip(themes) {
                        workbench.set_onboarding_setting(key, theme, cx);
                    }
                }
            }
            workbench.restore_color_theme(cx);
        });
    }

    /// Puts the agent's view where the small editor showed it.
    pub(super) fn finish_look(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.appearance.agent_touched {
            return;
        }
        let at_side = self.appearance.agent_at_side;
        let _ = self.workbench.update(cx, |workbench, cx| workbench.place_onboarding_view(AGENT_VIEW, at_side, window, cx));
        window.focus(&self.focus, cx);
    }

    fn look(&self, grown: f32) -> Option<Look> {
        Some(Look {
            workbench: self.workbench.upgrade()?,
            font: self.appearance.font.clone().into(),
            explorer_left: self.appearance.explorer_left,
            agent_at_side: self.appearance.agent_at_side,
            agent: self.agents.default_name().unwrap_or("Agent").to_owned().into(),
            grown,
        })
    }

    pub(super) fn appearance_step(&mut self, now: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if self.appearance.fonts.is_empty() {
            self.appearance.fonts = offered_fonts(&self.appearance.font, &cx.text_system().all_font_names());
        }
        let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
        let title = self.step_title(text("makeYours", "Make it yours."), text("tryLayout", "Try a layout before you settle in."), now, window);
        let size = gpui::size(px((width - 80.).min(860.)), px((height * 0.46).clamp(220., 460.)));
        let place = self.appearance.place.clone();
        let editor = self.look(0.).map(|look| {
            div()
                .relative()
                .w(size.width)
                .h(size.height)
                .rounded(px(PANEL_RADIUS))
                .overflow_hidden()
                .shadow(vec![gpui::BoxShadow { color: rgba([0., 0.04, 0.05], 0.36).into(), offset: gpui::point(px(0.), px(18.)), blur_radius: px(24.), spread_radius: px(-4.), inset: false }])
                .child(small_editor(&look, size, cx))
                .child(canvas(move |bounds, _, _| place.set(Some(bounds)), |_, _, _, _| ()).absolute().inset_0())
        });
        // On the way into the workbench the editor waits for its turn while the rest leaves.
        let editor_motion = if self.step() == Step::EditorReveal { (1., 0.) } else { self.element_motion(3, now) };
        let controls = self.look_controls(now, cx);
        let button = self.primary_button(text("openWanda", "Open Wanda →"), cx);
        page(height)
            .gap(px((height * 0.03).clamp(12., 30.)))
            .child(title)
            .child(risen(controls, self.element_motion(2, now)))
            .children(editor.map(|editor| risen(editor, editor_motion)))
            .child(risen(button, self.element_motion(4, now)))
            .into_any_element()
    }

    fn look_controls(&mut self, now: f32, cx: &mut Context<Self>) -> Div {
        let (scheme, left, side) = (self.appearance.scheme, self.appearance.explorer_left, self.appearance.agent_at_side);
        let row = |controls: Vec<AnyElement>| div().flex().flex_wrap().justify_center().gap(px(16.)).children(controls);
        let theme = self.segments(text("theme", "Theme"), &[("light", text("light", "Light"), scheme == Scheme::Light), ("dark", text("dark", "Dark"), scheme == Scheme::Dark), ("system", text("system", "System"), scheme == Scheme::System)], now, cx);
        let explorer = self.segments(text("explorer", "Explorer"), &[("left", text("left", "Left"), left), ("right", text("right", "Right"), !left)], now, cx);
        let agent = self.segments(text("agent", "Agent"), &[("side", text("side", "Side"), side), ("bottom", text("bottom", "Bottom"), !side)], now, cx);
        let fonts = self.appearance.fonts.clone();
        let ids: Vec<String> = (0..fonts.len()).map(|index| format!("font-{index}")).collect();
        let options: Vec<(&str, SharedString, bool)> = fonts.iter().zip(&ids).map(|(font, id)| (id.as_str(), SharedString::from(font.clone()), *font == self.appearance.font)).collect();
        let font = self.segments(text("font", "Font"), &options, now, cx);
        div().flex().flex_col().items_center().gap(px(10.)).child(row(vec![theme, explorer, agent])).child(row(vec![font]))
    }

    /// One choice out of a few, next to its name.
    fn segments(&mut self, name: SharedString, options: &[(&str, SharedString, bool)], now: f32, cx: &mut Context<Self>) -> AnyElement {
        let palette = self.palette(now);
        let mut segments = Vec::new();
        for (option, label, chosen) in options {
            let id = SharedString::from(format!("look-{option}"));
            if self.touch(Touch::Chosen, &id).target() != f32::from(u8::from(*chosen)) {
                self.send_touch(Touch::Chosen, &id, *chosen, cx);
            }
            let (hover, chosen_soft) = (self.touch(Touch::Hover, &id).value(now), self.touch(Touch::Chosen, &id).value(now));
            segments.push(
                self.pressable(id, format!("{name}: {label}"), cx)
                    .aria_selected(*chosen)
                    .px(px(11.))
                    .h(px(26.))
                    .flex()
                    .items_center()
                    .rounded(px(13.))
                    .whitespace_nowrap()
                    .bg(rgba(palette.text, 0.17 * chosen_soft + 0.05 * hover * (1. - chosen_soft)))
                    .text_color(rgba(palette.text, lerp(0.62, 1., chosen_soft.max(hover * 0.8))))
                    .child(label.clone()),
            );
        }
        div()
            .flex()
            .items_center()
            .gap(px(9.))
            .text_size(px(12.5))
            .child(div().text_color(rgba(palette.muted, 0.6)).child(name))
            .child(div().flex().gap(px(2.)).p(px(3.)).rounded(px(16.)).bg(rgba(palette.text, 0.07)).children(segments))
            .into_any_element()
    }

    /// The small editor on its way to the whole window, and then out of the workbench's.
    pub(super) fn revealed_editor(&self, now: f32, window: &Window, cx: &Context<Self>) -> Div {
        let reveal = self.reveal(now);
        let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
        let Some(look) = self.look(reveal.grown) else { return div() };
        let from = self.appearance.place.get().map_or([width * 0.1, height * 0.3, width * 0.8, height * 0.46], |place| [place.origin.x, place.origin.y, place.size.width, place.size.height].map(f32::from));
        let to = [0., 0., width, height];
        let [x, y, w, h]: [f32; 4] = std::array::from_fn(|index| lerp(from[index], to[index], reveal.grown));
        div()
            .absolute()
            .left(px(x))
            .top(px(y))
            .w(px(w))
            .h(px(h))
            .overflow_hidden()
            .rounded(px(PANEL_RADIUS * (1. - reveal.grown)))
            .opacity(1. - reveal.editor_gone)
            .child(small_editor(&look, gpui::size(px(w), px(h)), cx))
    }
}

/// Everything about the workbench that can be told in a picture of `size`.
fn small_editor(look: &Look, size: gpui::Size<Pixels>, cx: &gpui::App) -> Div {
    let workbench = look.workbench.read(cx);
    let color = |key: &str| workbench.color(key);
    let glyph = |name: &str, size: f32, color: Rgba| gpui::svg().external_path(crate::codicons::svg_path(&workbench.app_root, name).to_string_lossy().into_owned()).flex_none().size(px(size)).text_color(color);
    // From the picture's measures to the workbench's.
    let grow = |small: f32, real: f32| px(lerp(small, real, look.grown));
    let foreground = color("foreground");
    let faint = |alpha: f32| Hsla::from(foreground).opacity(alpha);
    let (editor_background, side_background) = (color("editor.background"), color("sideBar.background"));
    let (width, height): (f32, f32) = (size.width.into(), size.height.into());

    let activity_foreground = color("activityBar.foreground");
    let activity = div().flex_none().w(grow(38., 48.)).h_full().bg(color("activityBar.background")).flex().flex_col().items_center().pt(grow(12., 14.)).gap(grow(15., 24.)).children(
        ["files", "search", "source-control", "debug-alt", "extensions"].into_iter().enumerate().map(|(index, name)| glyph(name, lerp(16., 24., look.grown), Hsla::from(activity_foreground).opacity(if index == 0 { 1. } else { 0.5 }).into())),
    );
    let files = [("src", true, 0.), ("app.ts", false, 1.), ("main.ts", false, 1.), ("theme.ts", false, 1.), ("package.json", false, 0.), ("README.md", false, 0.)];
    let explorer = div()
        .flex_none()
        .w(px(lerp((width * 0.2).clamp(110., 170.), (width * 0.2).clamp(170., 300.), look.grown)))
        .h_full()
        .overflow_hidden()
        .bg(side_background)
        .text_color(color("sideBar.foreground"))
        .text_size(grow(11.5, 13.))
        .flex()
        .flex_col()
        .child(div().px(px(12.)).h(grow(30., 35.)).flex().items_center().text_size(grow(9.5, 11.)).font_weight(FontWeight::MEDIUM).text_color(faint(0.65)).child(text("explorerTitle", "EXPLORER")))
        .children(files.into_iter().map(|(name, folder, depth)| {
            let row = div().h(grow(21., 22.)).pl(px(10. + 12. * depth)).pr(px(8.)).flex().items_center().gap(px(5.)).whitespace_nowrap();
            let row = if name == "main.ts" { row.bg(color("list.inactiveSelectionBackground")) } else { row };
            row.child(glyph(if folder { "folder-opened" } else { "file" }, 13., faint(0.6).into())).child(name)
        }));

    let mono = look.font.clone();
    let lines = SAMPLE.iter().enumerate().map(|(index, pieces)| {
        let number = div().flex_none().w(grow(34., 52.)).pr(grow(14., 22.)).text_right().text_color(color("editorLineNumber.foreground")).child((index + 1).to_string());
        div().h(grow(20., 21.)).flex().items_center().whitespace_nowrap().child(number).children(pieces.iter().map(|(piece, scope)| div().flex_none().text_color(token_color(workbench, scope)).child(SharedString::from(*piece))))
    });
    let code = div().flex_1().min_h_0().overflow_hidden().pt(px(8.)).bg(editor_background).font_family(mono).text_size(grow(12.5, 13.)).children(lines);
    let tab = |name: &'static str, active: bool| {
        let tab = div().h_full().px(px(12.)).flex().items_center().gap(px(6.)).whitespace_nowrap();
        let (background, foreground) = if active { ("tab.activeBackground", "tab.activeForeground") } else { ("tab.inactiveBackground", "tab.inactiveForeground") };
        tab.bg(color(background)).text_color(color(foreground)).child(name)
    };
    let tabs = div().flex_none().h(grow(30., 35.)).w_full().overflow_hidden().bg(color("editorGroupHeader.tabsBackground")).text_size(grow(11.5, 13.)).flex().child(tab("main.ts", true)).child(tab("app.ts", false));

    let answer = |width: f32| div().h(px(6.)).w(gpui::relative(width)).rounded(px(3.)).bg(faint(0.16));
    let agent = div()
        .flex_none()
        .overflow_hidden()
        .bg(side_background)
        .text_color(foreground)
        .text_size(grow(11.5, 13.))
        .flex()
        .flex_col()
        .gap(px(9.))
        .p(px(12.))
        .child(div().flex_none().flex().items_center().gap(px(6.)).font_weight(FontWeight::MEDIUM).child(glyph("sparkle", 13., foreground)).child(look.agent.clone()))
        .child(div().flex_none().self_end().px(px(9.)).py(px(5.)).rounded(px(9.)).bg(faint(0.09)).child(text("sampleQuestion", "Make the greeting warmer")))
        .children([answer(0.9), answer(0.72), answer(0.8)])
        .child(div().flex_1())
        .child(div().flex_none().h(px(30.)).px(px(10.)).rounded(px(9.)).bg(color("input.background")).flex().items_center().justify_between().text_color(faint(0.45)).child(text("sampleInput", "Ask anything")).child(glyph("arrow-up", 13., faint(0.7).into())));
    let agent = match look.agent_at_side {
        true => agent.h_full().w(px(lerp((width * 0.25).clamp(140., 215.), (width * 0.25).clamp(215., 380.), look.grown))),
        false => agent.w_full().h(px(height * 0.36)),
    };
    let (beside, below) = if look.agent_at_side { (Some(agent), None) } else { (None, Some(agent)) };
    let middle = div().flex_1().min_w_0().h_full().overflow_hidden().bg(editor_background).flex().flex_col().child(tabs).child(code).children(below);

    let status = div()
        .flex_none()
        .h(px(22.))
        .w_full()
        .overflow_hidden()
        .px(px(10.))
        .bg(color("statusBar.background"))
        .text_color(color("statusBar.foreground"))
        .text_size(grow(10.5, 12.))
        .flex()
        .items_center()
        .justify_between()
        .whitespace_nowrap()
        .child(div().flex().items_center().gap(px(5.)).child(glyph("source-control", 11., color("statusBar.foreground"))).child("main"))
        .child("TypeScript");
    let title = div()
        .flex_none()
        .h(grow(30., 35.))
        .w_full()
        .bg(color("titleBar.activeBackground"))
        .text_color(color("titleBar.activeForeground"))
        .text_size(grow(11.5, 13.))
        .flex()
        .items_center()
        .justify_center()
        .relative()
        // The window's own buttons take over when the picture is the window.
        .child(div().absolute().left(px(12.)).flex().gap(px(7.)).opacity(1. - look.grown).children([0.28; 3].map(|alpha| div().size(px(10.)).rounded(px(5.)).bg(faint(alpha)))))
        .child("wanda");
    let body = div().flex_1().min_h_0().w_full().flex();
    // The secondary side bar is across from the primary one, as in the workbench.
    let body = match look.explorer_left {
        true => body.child(activity).child(explorer).child(middle).children(beside),
        false => body.children(beside).child(middle).child(explorer).child(activity),
    };
    div().w(size.width).h(size.height).flex().flex_col().bg(editor_background).child(title).child(body).child(status)
}

/// What the theme paints a piece of code with `scope` in.
fn token_color(workbench: &Workbench, scope: &str) -> Rgba {
    let foreground = || workbench.color("editor.foreground");
    if scope.is_empty() {
        return foreground();
    }
    let tokens = &workbench.theme.tokens;
    let style = tokens.style(&textmate::ScopeStack::from_names(&["source.ts", scope]));
    tokens.color_map().get(style.foreground as usize).and_then(|hex| crate::theme::parse_hex(hex)).unwrap_or_else(foreground)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_font_in_use_leads_the_installed_ones() {
        let installed: Vec<String> = ["Menlo", "Monaco", "Hack", "Arial"].map(str::to_owned).into();
        assert_eq!(first_family("'Berkeley Mono', Menlo, monospace"), "Berkeley Mono");
        assert_eq!(offered_fonts("Berkeley Mono", &installed), ["Berkeley Mono", "Menlo", "Hack", "Monaco"]);
        assert_eq!(offered_fonts("Hack", &installed), ["Hack", "Menlo", "Monaco"]);
        assert!(offered_fonts("", &[]).is_empty());
    }

    #[test]
    fn the_sample_is_the_program_it_claims_to_be() {
        let code: Vec<String> = SAMPLE.iter().map(|pieces| pieces.iter().map(|(piece, _)| *piece).collect()).collect();
        assert_eq!(code.join("\n"), "import { createApp } from \"./app\"\n\nconst editor = \"Wanda\"\nconst app = createApp({\n  editor,\n  theme: \"jade\",\n})\n\napp.start()");
    }
}
