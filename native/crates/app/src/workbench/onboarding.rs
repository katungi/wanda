//! The workbench's side of Wanda's onboarding (`crate::onboarding`): it starts it, stays out of sight and out of the
//! keyboard's way beneath it, and takes the window back from it.

use gpui::{AnyElement, AppContext, Context, Keystroke, Window, div, prelude::*};
use serde_json::Value;

use super::Workbench;
use super::layout::Part;
use crate::commands::Outcome;
use crate::command_palette::MenuItem as PaletteItem;
use crate::onboarding::{self, Event, Kind, Onboarding, Request};

const REPLAY_COMMAND: &str = "wanda.onboarding.replay";
const REPLAY_INTRO_COMMAND: &str = "wanda.onboarding.replayIntro";

pub(super) fn is_palette_command(id: &str) -> bool {
    [REPLAY_COMMAND, REPLAY_INTRO_COMMAND].contains(&id)
}

pub(super) fn palette_items() -> [PaletteItem; 2] {
    let item = |id: &str, title: String| PaletteItem { id: id.into(), title, category: Some("Wanda".into()), description: None, when: None, precondition: None, source: None };
    [
        item(REPLAY_COMMAND, crate::nls::localize_args("rscode/workbench/onboarding#replay", "Replay Onboarding", &[])),
        item(REPLAY_INTRO_COMMAND, crate::nls::localize_args("rscode/workbench/onboarding#replayIntro", "Replay Intro Animation", &[])),
    ]
}

impl Workbench {
    pub(super) fn register_onboarding_commands(&mut self) {
        for (id, kind) in [(REPLAY_COMMAND, Kind::Full), (REPLAY_INTRO_COMMAND, Kind::IntroOnly)] {
            self.commands.register(id, move |workbench, _, window, cx| {
                workbench.start_onboarding(Request { kind, speed: 1. }, window, cx);
                Outcome::done()
            });
        }
    }

    pub(crate) fn start_onboarding(&mut self, request: Request, window: &mut Window, cx: &mut Context<Self>) {
        if self.onboarding.is_some() {
            return;
        }
        let owner = cx.entity().downgrade();
        let onboarding = cx.new(|cx| Onboarding::new(request, self, window, cx, owner));
        cx.subscribe_in(&onboarding, window, move |workbench, ended, event, window, cx| match event {
            Event::Completed => {
                let work = ended.read(cx).terminal_work();
                workbench.end_onboarding(request.kind, work, window, cx);
            }
        })
        .detach();
        self.onboarding = Some(onboarding.clone());
        cx.notify();
        // `start` reads the workbench, which is in use here.
        cx.defer_in(window, move |_, window, cx| {
            window.defer(cx, move |window, cx| onboarding.update(cx, |onboarding, cx| onboarding.start(window, cx)));
        });
    }

    fn end_onboarding(&mut self, kind: Kind, work: Vec<Value>, window: &mut Window, cx: &mut Context<Self>) {
        self.onboarding = None;
        if kind == Kind::Full && self.editors.active().is_none() {
            self.open_welcome_page(true, window, cx);
        } else {
            window.focus(&self.editor_focus, cx);
        }
        for agent in work {
            drop(self.execute_command(onboarding::RUN_AGENT, vec![agent], window, cx));
        }
        cx.notify();
    }

    /// Whether the onboarding hides the workbench, which then draws nothing of its own.
    pub(super) fn is_covered(&self, cx: &gpui::App) -> bool {
        self.onboarding.as_ref().is_some_and(|onboarding| onboarding.read(cx).covers())
    }

    /// What the window shows while [`Self::is_covered`]: a dialog can still ask something over it.
    pub(super) fn covered_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let dialog = self.custom_dialog_widget(window, cx);
        div().relative().size_full().text_color(self.color("foreground")).text_size(gpui::px(13.)).children(self.onboarding.clone()).children(dialog.map(|dialog| gpui::deferred(dialog).with_priority(4))).into_any_element()
    }

    /// The onboarding as it leaves, over everything of the workbench.
    pub(super) fn onboarding_layer(&self) -> Option<AnyElement> {
        let onboarding = self.onboarding.clone()?;
        Some(gpui::deferred(div().absolute().inset_0().child(onboarding)).with_priority(3).into_any_element())
    }

    /// Whether the onboarding has the keyboard and what it did with the key: the workbench's own shortcuts wait, except
    /// those that hide, minimize, close and quit.
    pub(super) fn onboarding_takes_key(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(onboarding) = self.onboarding.clone().filter(|_| self.dialogs.is_empty()) else { return false };
        let modifiers = keystroke.modifiers;
        if modifiers.platform && !modifiers.control && matches!(keystroke.key.as_str(), "q" | "h" | "m" | "w") {
            return false;
        }
        // The onboarding writes settings through the workbench, which is in use here.
        let keystroke = keystroke.clone();
        window.defer(cx, move |window, cx| {
            onboarding.update(cx, |onboarding, cx| onboarding.key(&keystroke, window, cx));
        });
        true
    }

    pub(crate) fn set_onboarding_setting(&mut self, key: &str, value: Value, cx: &mut Context<Self>) {
        if let Outcome::Ready(Err(error)) = self.write_user_setting_value(key, value, cx) {
            eprintln!("[onboarding] writing {key}: {error}");
        }
        if key == "window.appIcon" {
            self.sync_app_icon();
        }
    }

    pub(crate) fn is_in_auxiliary_bar(&self, container: &str) -> bool {
        self.container_location(container) == Part::AuxiliaryBar
    }

    pub(crate) fn place_onboarding_view(&mut self, container: &'static str, at_side: bool, window: &mut Window, cx: &mut Context<Self>) {
        let part = if at_side { Part::AuxiliaryBar } else { Part::Panel };
        if self.container_location(container) != part {
            self.move_view_container(container, part, window, cx);
        }
    }
}

#[cfg(test)]
impl Workbench {
    pub(crate) fn onboarding_for_tests(&self) -> Option<gpui::Entity<Onboarding>> {
        self.onboarding.clone()
    }
}
