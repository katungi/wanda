//! "Bring your setup.": the editors on this computer, what one of them can give, and its things on their way over.

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;

use gpui::{AnyElement, Context, Div, FontWeight, Image, ImageFormat, SharedString, Stateful, Window, canvas, div, img, prelude::*, px, svg};

use super::palette::rgba;
use super::sound::Cue;
use super::state::{Motion, Step};
use super::timeline::{Rect, lerp, smoothstep};
use super::view::{page, risen, text};
use super::{Onboarding, Touch, logo};
use crate::nls::{localize_args, localize_key};
use crate::settings_import::{self, Source};

/// Even an import that is over at once is seen.
const TRAVEL_MS: f32 = 1900.;
const OPEN_MS: f32 = 420.;
/// How many things are drawn on their way.
const TRAVELLERS: usize = 9;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Part {
    Settings,
    Keybindings,
    Extensions,
    Snippets,
}

impl Part {
    pub const ALL: [Part; 4] = [Part::Settings, Part::Keybindings, Part::Extensions, Part::Snippets];

    fn name(self) -> String {
        let (key, name) = match self {
            Part::Settings => ("vs/workbench/services/userDataProfile/browser/settingsResource#settings", "Settings"),
            Part::Keybindings => ("vs/workbench/services/userDataProfile/browser/keybindingsResource#keybindings", "Keyboard Shortcuts"),
            Part::Extensions => ("vs/workbench/services/userDataProfile/browser/extensionsResource#extensions", "Extensions"),
            Part::Snippets => ("vs/workbench/services/userDataProfile/browser/snippetsResource#snippets", "Snippets"),
        };
        localize_key(Some(key), name).into_owned()
    }

    fn icon(self) -> &'static str {
        match self {
            Part::Settings => "settings-gear",
            Part::Keybindings => "keyboard",
            Part::Extensions => "extensions",
            Part::Snippets => "symbol-snippet",
        }
    }

    fn count(self, contents: &settings_import::Import) -> usize {
        match self {
            Part::Settings => contents.settings.len(),
            Part::Keybindings => contents.keybindings.len(),
            Part::Extensions => contents.extensions.len(),
            Part::Snippets => contents.snippets.len(),
        }
    }
}

/// `contents` without the parts that are not `wanted`. The views' places and the recent folders follow the settings.
pub fn only(mut contents: settings_import::Import, wanted: [bool; 4]) -> settings_import::Import {
    let [settings, keybindings, extensions, snippets] = wanted;
    if !settings {
        contents.settings.clear();
        contents.ui_state.clear();
        contents.recently_opened.clear();
    }
    if !keybindings {
        contents.keybindings.clear();
    }
    if !extensions {
        contents.extensions.clear();
        contents.disabled_extensions.clear();
    }
    if !snippets {
        contents.snippets.clear();
    }
    contents
}

struct Editor {
    source: Source,
    icon: Option<Arc<Image>>,
}

/// How an import went.
struct Report {
    settings: usize,
    keybindings: usize,
    snippets: usize,
    /// The ones to install, and the ones that did not, each with why.
    extensions: usize,
    failed: Vec<(String, String)>,
    left_out: usize,
}

enum Stage {
    Choosing,
    /// Its things travel; `report` is there from the moment the files are written, `installs` while extensions do.
    Moving { report: Report, installs: bool },
    Failed(String),
}

pub struct Import {
    editors: Option<Vec<Editor>>,
    /// The editor to take from; nobody is to start fresh.
    chosen: Option<usize>,
    contents: Option<settings_import::Import>,
    wanted: [bool; 4],
    opened: Motion,
    /// How much of the way is done, from 0 to 1.
    travel: Motion,
    done: Rc<Cell<usize>>,
    stage: Stage,
    chimed: bool,
}

impl Import {
    pub fn new() -> Self {
        Self { editors: None, chosen: None, contents: None, wanted: [true; 4], opened: Motion::resting(0.), travel: Motion::resting(0.), done: Rc::default(), stage: Stage::Choosing, chimed: false }
    }

    /// Finds the editors on this computer, once.
    pub fn look_for_sources(&mut self, cx: &mut Context<Onboarding>) {
        if self.editors.is_some() || cfg!(test) {
            return;
        }
        let found = cx.background_spawn(async {
            let sources = crate::workbench::import_sources();
            sources.into_iter().map(|source| Editor { icon: app_icon(source.name), source }).collect::<Vec<_>>()
        });
        cx.spawn(async move |onboarding, cx| {
            let editors = found.await;
            let _ = onboarding.update(cx, |onboarding, cx| {
                onboarding.import.editors = Some(editors);
                cx.notify();
            });
        })
        .detach();
    }

    pub fn is_moving(&self, now: f32) -> bool {
        self.opened.is_moving(now) || self.travel.is_moving(now) || matches!(self.stage, Stage::Moving { installs: true, .. })
    }

    /// How far the import itself is.
    fn progress(&self) -> f32 {
        match &self.stage {
            Stage::Moving { report, installs: true } => 0.35 + 0.65 * self.done.get() as f32 / report.extensions.max(1) as f32,
            Stage::Moving { .. } => 1.,
            _ => 0.,
        }
    }
}

/// The largest PNG in an `.icns` file, whose entries are a four letter type, a length and the data.
fn png_of_icns(bytes: &[u8]) -> Option<&[u8]> {
    let mut rest = bytes.strip_prefix(b"icns")?.get(4..)?;
    let mut best: Option<&[u8]> = None;
    while let Some(length) = rest.get(4..8) {
        let length = u32::from_be_bytes(length.try_into().ok()?) as usize;
        let data = rest.get(8..length)?;
        // 512 pixels are plenty.
        if data.starts_with(b"\x89PNG") && data.len() < 700_000 && best.is_none_or(|best| data.len() > best.len()) {
            best = Some(data);
        }
        rest = &rest[length..];
    }
    best
}

/// The icon of the installed app, read from the app itself.
fn app_icon(editor: &str) -> Option<Arc<Image>> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let app = match editor {
        "VS Code" => "Visual Studio Code",
        "VS Code Insiders" => "Visual Studio Code - Insiders",
        other => other,
    };
    let folders = [PathBuf::from("/Applications"), crate::home_dir().unwrap_or_default().join("Applications")];
    folders.iter().find_map(|folder| {
        let contents = folder.join(format!("{app}.app/Contents"));
        let info = std::fs::read_to_string(contents.join("Info.plist")).ok()?;
        let name = info.split_once("<key>CFBundleIconFile</key>")?.1.split_once("<string>")?.1.split_once("</string>")?.0.to_owned();
        let bytes = std::fs::read(contents.join("Resources").join(Path::new(&name).with_extension("icns"))).ok()?;
        Some(Arc::new(Image::from_bytes(ImageFormat::Png, png_of_icns(&bytes)?.to_vec())))
    })
}

impl Onboarding {
    pub(super) fn activate_import(&mut self, id: &str, _window: &mut Window, cx: &mut Context<Self>) {
        if matches!(self.import.stage, Stage::Moving { .. }) {
            return;
        }
        if let Some(index) = id.strip_prefix("part-").and_then(|index| index.parse::<usize>().ok()) {
            if let Some(wanted) = self.import.wanted.get_mut(index) {
                *wanted = !*wanted;
                self.sound.play(Cue::Select);
            }
            return;
        }
        let chosen = id.strip_prefix("source-").and_then(|index| index.parse::<usize>().ok()).filter(|index| self.import.editors.as_ref().is_some_and(|editors| *index < editors.len()));
        self.sound.play(Cue::Select);
        self.import.stage = Stage::Choosing;
        if chosen == self.import.chosen {
            return;
        }
        self.clock.tick();
        self.import.chosen = chosen;
        self.import.contents = None;
        self.import.wanted = [true; 4];
        self.import.opened = Motion::resting(0.);
        let Some(source) = chosen.and_then(|index| self.import.editors.as_ref()?.get(index)).map(|editor| editor.source.clone()) else { return };
        let read = cx.background_spawn(async move { settings_import::read(&source) });
        cx.spawn(async move |onboarding, cx| {
            let contents = read.await;
            let _ = onboarding.update(cx, |onboarding, cx| {
                if onboarding.import.chosen == chosen {
                    let now = onboarding.clock.tick();
                    onboarding.import.wanted = Part::ALL.map(|part| part.count(&contents) > 0);
                    onboarding.import.contents = Some(contents);
                    let duration = if onboarding.reduces_motion { 1. } else { OPEN_MS };
                    onboarding.import.opened.send(1., duration, now);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    /// Brings over what is chosen. Whether there was anything, so that the step stays.
    pub(super) fn begin_import(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        if !matches!(self.import.stage, Stage::Choosing) || !self.import.wanted.contains(&true) {
            return false;
        }
        let Some(source) = self.import.chosen.and_then(|index| Some(self.import.editors.as_ref()?.get(index)?.source.clone())) else { return false };
        // Still reading: the button does nothing yet.
        let Some(contents) = self.import.contents.clone() else { return true };
        let contents = only(contents, self.import.wanted);
        if Part::ALL.iter().all(|part| part.count(&contents) == 0) {
            return false;
        }
        let left_out = contents.left_out;
        let done = Rc::new(Cell::new(0));
        let started = self.workbench.update(cx, |workbench, cx| {
            workbench.apply_settings_import(contents, window, cx).map(|applied| {
                let missing = applied.missing.len();
                let installs = (missing > 0).then(|| workbench.install_imported_extensions(&source, applied.missing, done.clone(), window, cx));
                (applied.written, missing, installs)
            })
        });
        let now = self.clock.tick();
        self.import.done = done;
        match started {
            Ok(Ok((written, extensions, installs))) => {
                let report = Report { settings: written.settings, keybindings: written.keybindings, snippets: written.snippets, extensions, failed: Vec::new(), left_out };
                self.import.stage = Stage::Moving { report, installs: installs.is_some() };
                self.import.travel = Motion::resting(0.);
                self.import.chimed = false;
                let duration = if self.reduces_motion { 1. } else { TRAVEL_MS };
                self.import.travel.send(self.import.progress(), duration, now);
                self.sound.play(Cue::Advance);
                self.appearance.take_settings(self.workbench.clone(), cx);
                if let Some(installs) = installs {
                    cx.spawn(async move |onboarding, cx| {
                        let failures = installs.await;
                        let _ = onboarding.update(cx, |onboarding, cx| {
                            if let Stage::Moving { report, installs } = &mut onboarding.import.stage {
                                (report.failed, *installs) = (failures, false);
                            }
                            cx.notify();
                        });
                    })
                    .detach();
                }
            }
            Ok(Err(error)) => self.import.stage = Stage::Failed(error),
            Err(_) => return false,
        }
        cx.notify();
        true
    }

    /// Lets the drawn progress follow the real one.
    fn follow_import(&mut self, now: f32) {
        if !matches!(self.import.stage, Stage::Moving { .. }) {
            return;
        }
        let progress = self.import.progress();
        if progress > self.import.travel.target() {
            let duration = if self.reduces_motion { 1. } else { 900. };
            self.import.travel.send(progress, duration, now);
        }
        if !self.import.chimed && self.import.travel.value(now) >= 0.995 {
            self.import.chimed = true;
            self.sound.play(Cue::Done);
        }
    }

    /// A name with a picture that can be chosen.
    pub(super) fn card(&mut self, id: SharedString, label: SharedString, chosen: bool, now: f32, cx: &mut Context<Self>) -> Stateful<Div> {
        if self.touch(Touch::Chosen, &id).target() != f32::from(u8::from(chosen)) {
            self.send_touch(Touch::Chosen, &id, chosen, cx);
        }
        let palette = self.palette(now);
        let (hover, chosen_soft) = (self.touch(Touch::Hover, &id).value(now), self.touch(Touch::Chosen, &id).value(now));
        let press = self.touch(Touch::Press, &id).value(now);
        self.pressable(id, label, cx)
            .aria_selected(chosen)
            .relative()
            .top(px(press - 2. * hover * (1. - press)))
            .rounded(px(14.))
            .bg(rgba(palette.text, 0.055 + 0.05 * hover + 0.08 * chosen_soft))
            .border_1()
            .border_color(rgba(palette.text, 0.55 * chosen_soft))
            .text_color(rgba(palette.text, lerp(0.86, 1., hover.max(chosen_soft))))
    }

    /// A codicon in the onboarding's colors.
    pub(super) fn glyph(&self, name: &str, size: f32, color: gpui::Rgba) -> gpui::Svg {
        svg().external_path(crate::codicons::svg_path(&self.app_root, name).to_string_lossy().into_owned()).flex_none().size(px(size)).text_color(color)
    }

    fn editor_icon(&self, index: usize, size: f32) -> AnyElement {
        let palette = self.palette(self.clock.now());
        let Some(editor) = self.import.editors.as_ref().and_then(|editors| editors.get(index)) else { return div().into_any_element() };
        match &editor.icon {
            Some(icon) => img(icon.clone()).size(px(size)).flex_none().into_any_element(),
            None => div()
                .size(px(size))
                .flex_none()
                .rounded(px(size * 0.23))
                .bg(rgba(palette.text, 0.16))
                .flex()
                .items_center()
                .justify_center()
                .text_size(px(size * 0.44))
                .font_weight(FontWeight::SEMIBOLD)
                .child(editor.source.name.chars().next().unwrap_or('E').to_string())
                .into_any_element(),
        }
    }

    pub(super) fn settings_import(&mut self, now: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        self.follow_import(now);
        let height: f32 = window.viewport_size().height.into();
        let title = self.step_title(text("bringSetup", "Bring your setup."), text("comingFrom", "Pick the editor you're coming from."), now, window);
        let moving = matches!(self.import.stage, Stage::Moving { .. });
        let content = if moving { self.import_journey(now) } else { self.import_choice(now, cx) };
        let label = match (&self.import.stage, self.import.chosen) {
            (Stage::Moving { installs: true, .. }, _) => text("continueWhile", "Continue while it finishes →"),
            (Stage::Choosing, Some(index)) if self.import.wanted.contains(&true) => {
                let name = self.import.editors.as_ref().and_then(|editors| editors.get(index)).map_or("", |editor| editor.source.name);
                localize_args("rscode/workbench/onboarding#bringFrom", "Bring it from {0} →", &[name]).into()
            }
            _ => text("continue", "Continue →"),
        };
        let button = self.primary_button(label, cx);
        page(height).child(title).child(risen(content, self.element_motion(2, now))).child(risen(button, self.element_motion(3, now))).into_any_element()
    }

    fn import_choice(&mut self, now: f32, cx: &mut Context<Self>) -> Div {
        let palette = self.palette(now);
        let names: Vec<&'static str> = self.import.editors.iter().flatten().map(|editor| editor.source.name).collect();
        let chosen = self.import.chosen;
        let mut cards = Vec::new();
        for (index, name) in names.into_iter().enumerate() {
            let icon = self.editor_icon(index, 52.);
            let card = self.card(format!("import-source-{index}").into(), name.into(), chosen == Some(index), now, cx);
            cards.push(card.w(px(128.)).h(px(122.)).flex().flex_col().items_center().justify_center().gap(px(12.)).text_size(px(13.)).child(icon).child(name).into_any_element());
        }
        let fresh = text("fresh", "Start fresh");
        let sparkle = div().size(px(52.)).flex().items_center().justify_center().child(self.glyph("sparkle", 30., rgba(palette.text, 0.9)));
        let card = self.card("import-fresh".into(), fresh.clone(), chosen.is_none(), now, cx);
        cards.push(card.w(px(128.)).h(px(122.)).flex().flex_col().items_center().justify_center().gap(px(12.)).text_size(px(13.)).child(sparkle).child(fresh).into_any_element());
        let opened = self.import.opened.value(now);
        let below = match (&self.import.stage, chosen, &self.import.contents) {
            (Stage::Failed(error), ..) => note(error.clone().into(), rgba(palette.text, 0.9)).into_any_element(),
            (_, Some(_), Some(_)) => self.import_parts(now, cx).opacity(opened).top(px(10. * (1. - opened))).into_any_element(),
            (_, Some(_), None) => note(text("reading", "Taking a look…"), rgba(palette.muted, 0.7)).into_any_element(),
            _ if self.import.editors.is_none() => note(text("looking", "Looking for your editors…"), rgba(palette.muted, 0.7)).into_any_element(),
            _ => note(text("freshNote", "You can import later from the Command Palette."), rgba(palette.muted, 0.7)).into_any_element(),
        };
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(22.))
            .child(div().flex().flex_wrap().justify_center().gap(px(14.)).max_w(px(720.)).children(cards))
            .child(div().h(px(84.)).flex().flex_col().items_center().justify_center().child(below))
    }

    /// What the chosen editor has, each to be left behind.
    fn import_parts(&mut self, now: f32, cx: &mut Context<Self>) -> Div {
        let palette = self.palette(now);
        let Some(contents) = &self.import.contents else { return div() };
        let (counts, left_out) = (Part::ALL.map(|part| part.count(contents)), contents.left_out);
        if counts == [0; 4] {
            return div().relative().child(note(text("nothing", "There is nothing to bring from here."), rgba(palette.muted, 0.8)));
        }
        let mut pills = Vec::new();
        for (index, part) in Part::ALL.into_iter().enumerate().filter(|(index, _)| counts[*index] > 0) {
            let wanted = self.import.wanted[index];
            let icon = self.glyph(if wanted { "check" } else { part.icon() }, 14., rgba(palette.text, if wanted { 1. } else { 0.5 }));
            let pill = self.card(format!("import-part-{index}").into(), part.name().into(), wanted, now, cx);
            pills.push(
                pill.rounded(px(18.))
                    .h(px(36.))
                    .px(px(14.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .text_size(px(13.))
                    .child(icon)
                    .child(part.name())
                    .child(div().text_color(rgba(palette.muted, 0.6)).child(counts[index].to_string())),
            );
        }
        let left_out = (left_out > 0).then(|| note(localize_args("rscode/workbench/onboarding#leftOut", "{0} settings and extensions Wanda has no use for stay behind.", &[&left_out.to_string()]).into(), rgba(palette.muted, 0.6)));
        div().relative().flex().flex_col().items_center().gap(px(12.)).child(div().flex().flex_wrap().justify_center().gap(px(10.)).children(pills)).children(left_out)
    }

    /// The other editor, Wanda, and between them what is on its way.
    fn import_journey(&mut self, now: f32) -> Div {
        let palette = self.palette(now);
        let travelled = self.import.travel.value(now);
        let Stage::Moving { report, installs } = &self.import.stage else { return div() };
        const WIDTH: f32 = 520.;
        const HEIGHT: f32 = 132.;
        const SIDE: f32 = 84.;
        let parts: Vec<Part> = Part::ALL.into_iter().enumerate().filter(|(index, _)| self.import.wanted[*index]).map(|(_, part)| part).collect();
        let travellers = (0..TRAVELLERS).map(|index| {
            // Each has its stretch of the whole progress; where that waits, they float.
            let from = index as f32 / TRAVELLERS as f32 * 0.72;
            let along = smoothstep((travelled - from) / 0.28);
            let float = if self.reduces_motion { 0. } else { (now / 700. + index as f32 * 1.7).sin() * 3. };
            let height = [-26., 8., 30., -6., 22., -32., 14., -16., 2.][index];
            let x = lerp(SIDE * 0.5, WIDTH - SIDE * 0.5, along) - 13.;
            let y = HEIGHT / 2. - 13. + (height + float) * (along * std::f32::consts::PI).sin();
            let shown = (along * 7.).min((1. - along) * 7.).clamp(0., 1.);
            let part = parts[index % parts.len().max(1)];
            div()
                .absolute()
                .left(px(x))
                .top(px(y))
                .size(px(26.))
                .rounded(px(8.))
                .bg(rgba(palette.text, 0.16))
                .opacity(shown)
                .flex()
                .items_center()
                .justify_center()
                .child(self.glyph(part.icon(), 15., rgba(palette.text, 0.95)))
        });
        let travellers: Vec<_> = travellers.collect();
        // Wanda takes a breath with everything that arrives.
        let icon = self.icon;
        let landing = if self.reduces_motion { 0. } else { (travelled * TRAVELLERS as f32 * std::f32::consts::PI).sin().abs() * (1. - smoothstep((travelled - 0.9) / 0.1)) };
        let wanda = canvas(|_, _, _| (), move |bounds, (), window, cx| {
            let size = SIDE * (0.9 + 0.05 * landing);
            let (x, y) = (f32::from(bounds.center().x) - size / 2., f32::from(bounds.center().y) - size / 2.);
            logo::paint_icon(Rect { x, y, width: size, height: size }, 0., icon, window, cx);
        });
        let line = div()
            .absolute()
            .left(px(SIDE + 14.))
            .top(px(HEIGHT / 2. - 1.))
            .w(px(WIDTH - 2. * SIDE - 28.))
            .h(px(2.))
            .rounded(px(1.))
            .bg(rgba(palette.text, 0.12))
            .child(div().h_full().rounded(px(1.)).bg(rgba(palette.text, 0.6)).w(gpui::relative(travelled)));
        let source = self.import.chosen.map(|index| self.editor_icon(index, SIDE));
        let stage = div()
            .relative()
            .w(px(WIDTH))
            .h(px(HEIGHT))
            .child(line)
            .children(travellers)
            .child(div().absolute().left_0().top(px((HEIGHT - SIDE) / 2.)).children(source))
            .child(div().absolute().right_0().top(px((HEIGHT - SIDE) / 2.)).size(px(SIDE)).child(wanda.size_full()));
        let done = !installs && travelled >= 0.995;
        let state = match (installs, done) {
            (true, _) => localize_args("rscode/workbench/onboarding#installing", "Installing extensions: {0} of {1}", &[&self.import.done.get().min(report.extensions).to_string(), &report.extensions.to_string()]),
            (false, false) => text("bringing", "Bringing it over…").to_string(),
            (false, true) if report.failed.is_empty() => text("allHere", "Everything is here.").to_string(),
            (false, true) => text("mostHere", "Almost everything is here.").to_string(),
        };
        let counts = [
            (Part::Settings, report.settings),
            (Part::Keybindings, report.keybindings),
            (Part::Snippets, report.snippets),
            (Part::Extensions, if done { report.extensions - report.failed.len().min(report.extensions) } else { 0 }),
        ];
        let arrived: Vec<_> = counts.into_iter().filter(|(_, count)| *count > 0).map(|(part, count)| {
            div().flex().items_center().gap(px(7.)).child(self.glyph("check", 14., rgba(palette.text, 0.95))).child(format!("{count} {}", part.name()))
        }).collect();
        let mut notes = Vec::new();
        if !report.failed.is_empty() {
            let mut names = report.failed.iter().take(3).map(|(id, _)| id.as_str()).collect::<Vec<_>>().join(", ");
            if report.failed.len() > 3 {
                names += "…";
            }
            notes.push(note(localize_args("rscode/workbench/onboarding#notInstalled", "{0} extensions could not be installed: {1}", &[&report.failed.len().to_string(), &names]).into(), rgba(palette.muted, 0.75)));
        }
        if report.left_out > 0 {
            notes.push(note(localize_args("rscode/workbench/onboarding#leftOut", "{0} settings and extensions Wanda has no use for stay behind.", &[&report.left_out.to_string()]).into(), rgba(palette.muted, 0.6)));
        }
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(14.))
            .child(stage)
            .child(div().text_size(px(16.)).font_weight(FontWeight::MEDIUM).child(state))
            .child(div().h(px(20.)).flex().gap(px(20.)).text_size(px(13.)).text_color(rgba(palette.muted, 0.85)).children(arrived))
            .child(div().h(px(44.)).flex().flex_col().items_center().gap(px(4.)).children(notes))
    }

    /// Whether the button of the import step does the import instead of leaving the step.
    pub(super) fn takes_import(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.step() == Step::SettingsImport && self.begin_import(window, cx)
    }
}

/// A small line under what it is about.
pub fn note(line: SharedString, color: gpui::Rgba) -> Div {
    div().max_w(px(620.)).text_center().text_size(px(13.)).line_height(px(19.)).text_color(color).child(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwanted_parts_stay_behind() {
        let contents = settings_import::Import {
            settings: [("editor.fontSize".to_owned(), 14.into())].into_iter().collect(),
            keybindings: vec![serde_json::json!({ "key": "cmd+1" })],
            extensions: vec!["a.b".into()],
            disabled_extensions: vec!["a.b".into()],
            snippets: vec![("a.json".into(), PathBuf::from("/a.json"))],
            ui_state: [("a.hidden".to_owned(), "1".into())].into_iter().collect(),
            ..Default::default()
        };
        assert_eq!(only(contents.clone(), [true; 4]), contents);
        let kept = only(contents, [false, true, false, false]);
        assert_eq!(Part::ALL.map(|part| part.count(&kept)), [0, 1, 0, 0]);
        assert!(kept.ui_state.is_empty() && kept.disabled_extensions.is_empty());
    }

    #[test]
    fn the_picture_of_an_icns_file_is_its_largest_png() {
        let entry = |kind: &[u8; 4], data: &[u8]| [kind.as_slice(), &(data.len() as u32 + 8).to_be_bytes(), data].concat();
        let entries = [entry(b"ic07", b"\x89PNG small"), entry(b"ic08", b"\x89PNG a larger one"), entry(b"info", b"something that is even longer")].concat();
        let file = [b"icns".as_slice(), &(entries.len() as u32 + 8).to_be_bytes(), &entries].concat();
        assert_eq!(png_of_icns(&file), Some(b"\x89PNG a larger one".as_slice()));
        assert_eq!(png_of_icns(b"icns\0\0"), None);
        assert_eq!(png_of_icns(b"nothing"), None);
    }
}
