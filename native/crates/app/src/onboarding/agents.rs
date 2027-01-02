//! "Who do you code with?": the agents the bundled extension found, and which of them Wanda offers.
//!
//! Looking only asks an installed agent's own command line whether it is signed in. An agent that can sign in through the
//! browser does so here when the user presses the button for it (`signin.js` of the extension). What installs an agent, or
//! signs in to another one, runs in a terminal the user sees, once the setup is over, and only when they asked for it here.

use std::collections::BTreeSet;
use std::time::Duration;

use gpui::{AnyElement, Context, Div, FontWeight, SharedString, Window, div, linear_color_stop, linear_gradient, prelude::*, px, rgb, svg};
use serde_json::{Value, json};

use super::import::note;
use super::palette::rgba;
use super::surface::backed;
use super::view::{page, text};
use super::{Onboarding, Touch};
use crate::commands::Outcome;

const DETECT: &str = "wanda.agents.detect";
const CHOOSE: &str = "wanda.agents.choose";
pub const RUN: &str = "wanda.agents.run";
const SIGN_IN: &str = "wanda.agents.signIn";
const CANCEL_SIGN_IN: &str = "wanda.agents.cancelSignIn";
/// The extension host starts while the launch plays.
const ATTEMPTS: usize = 60;
/// The cells that keep moving at the end of a chosen agent, and how wide they are together.
const STRIP: i32 = 12;
const STRIP_WIDTH: f32 = 72.;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Readiness {
    Ready,
    NeedsSignIn,
    NeedsUpdate,
    NotInstalled,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Agent {
    pub id: String,
    pub name: String,
    pub plan: String,
    pub account: Option<String>,
    install: Option<String>,
    login: Option<String>,
    /// It signs in through the browser, without a terminal.
    signs_in_here: bool,
    pub readiness: Readiness,
}

impl Agent {
    /// One entry of `agents.js` `detect`.
    fn from_json(value: &Value) -> Option<Agent> {
        let string = |key: &str| value[key].as_str().map(str::to_owned);
        let readiness = match () {
            _ if value["installed"] != json!(true) => Readiness::NotInstalled,
            _ if value["outdated"] == json!(true) => Readiness::NeedsUpdate,
            _ if value["signedIn"] == json!(false) => Readiness::NeedsSignIn,
            _ => Readiness::Ready,
        };
        Some(Agent { id: string("id")?, name: string("name")?, plan: string("plan").unwrap_or_default(), account: string("account"), install: string("install"), login: string("login"), signs_in_here: value["signIn"] == json!(true), readiness })
    }

    fn wants_sign_in(&self) -> bool {
        self.signs_in_here && self.readiness == Readiness::NeedsSignIn
    }

    /// The command that makes it ready.
    fn remedy(&self) -> Option<&str> {
        match self.readiness {
            Readiness::Ready => None,
            Readiness::NeedsSignIn => self.login.as_deref(),
            Readiness::NeedsUpdate | Readiness::NotInstalled => self.install.as_deref(),
        }
    }
}

/// The agents the user wants, and the one a new chat starts with.
#[derive(Debug, Default, PartialEq)]
pub struct Selection {
    pub chosen: BTreeSet<String>,
    pub default: Option<String>,
}

impl Selection {
    fn toggle(&mut self, id: &str) {
        if !self.chosen.remove(id) {
            self.chosen.insert(id.to_owned());
            self.default.get_or_insert_with(|| id.to_owned());
        } else if self.default.as_deref() == Some(id) {
            self.default = self.chosen.first().cloned();
        }
    }

    fn make_default(&mut self, id: &str) {
        self.chosen.insert(id.to_owned());
        self.default = Some(id.to_owned());
    }
}

/// How far the sign-in the user started here is.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum SignIn {
    Idle,
    InBrowser,
    Failed,
}

pub struct Agents {
    found: Option<Vec<Agent>>,
    looking: bool,
    failed: bool,
    /// Why the extension host, which looks, does not run.
    failure: Option<SharedString>,
    selection: Selection,
    sign_in: SignIn,
    /// The user was here, so what is selected is their choice.
    seen: bool,
}

impl Agents {
    pub fn new() -> Self {
        Self { found: None, looking: false, failed: false, failure: None, selection: Selection::default(), sign_in: SignIn::Idle, seen: false }
    }

    /// The name of the agent new chats start with.
    pub fn default_name(&self) -> Option<&str> {
        let default = self.selection.default.as_ref()?;
        self.found.iter().flatten().find(|agent| agent.id == *default).map(|agent| agent.name.as_str())
    }

    fn take(&mut self, found: Vec<Agent>) {
        self.selection.chosen = found.iter().filter(|agent| agent.readiness == Readiness::Ready).map(|agent| agent.id.clone()).collect();
        self.selection.default = found.iter().find(|agent| agent.readiness == Readiness::Ready).map(|agent| agent.id.clone());
        self.found = Some(found);
    }

    /// The agents as they are after a sign-in. What the user chose stays.
    fn retake(&mut self, found: Vec<Agent>) {
        self.found = Some(found);
    }

    /// The chosen agent that can sign in here, with its name.
    fn to_sign_in(&self) -> Option<&Agent> {
        self.found.iter().flatten().find(|agent| agent.wants_sign_in() && self.selection.chosen.contains(&agent.id))
    }

    /// The chosen agents that are not ready, each for a terminal or the chat's sign-in: the arguments of [`RUN`].
    pub fn left_to_run(&self) -> Vec<Value> {
        let agents = self.found.iter().flatten().filter(|agent| self.seen && self.selection.chosen.contains(&agent.id) && agent.remedy().is_some());
        agents.map(|agent| json!({ "id": agent.id, "login": agent.readiness == Readiness::NeedsSignIn })).collect()
    }
}

/// The two ends of an agent's color, and the color its mark has on it: those its maker shows it in.
fn brand(id: &str) -> Option<[u32; 3]> {
    Some(match id {
        "claude" => [0xD97757, 0xD97757, 0xFFFFFF],
        "codex" => [0xFFFFFF, 0xFFFFFF, 0x0D0D0D],
        "opencode" => [0x211E1E, 0x211E1E, 0xF1ECEC],
        "cursor" => [0x14120B, 0x14120B, 0xEDECEC],
        "gemini" => [0x4285F4, 0x9B72CB, 0xFFFFFF],
        "copilot" => [0x8534F3, 0x8534F3, 0xFFFFFF],
        "qwen" => [0x615CED, 0x615CED, 0xFFFFFF],
        "goose" => [0xF4F4F1, 0xF4F4F1, 0x101010],
        _ => return None,
    })
}

impl Onboarding {
    /// Asks the agent extension, as soon as it runs, which agents are on this computer.
    pub(super) fn detect_agents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.agents.looking || self.agents.found.is_some() || cfg!(test) {
            return;
        }
        (self.agents.looking, self.agents.failed, self.agents.failure) = (true, false, None);
        let workbench = self.workbench.clone();
        cx.spawn_in(window, async move |onboarding, cx| {
            let (mut found, mut failure) = (None, None);
            for _ in 0..ATTEMPTS {
                // Without a host nothing answers, however often it is asked.
                failure = workbench.read_with(cx, |workbench, _| workbench.extension_host_failure.clone()).ok().flatten();
                if failure.is_some() {
                    break;
                }
                let Ok(outcome) = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command(DETECT, Vec::new(), window, cx)) else { return };
                let result = match outcome {
                    Outcome::Ready(result) => result,
                    Outcome::Pending(reply) => reply.await.unwrap_or(Err(Value::Null)),
                };
                if let Ok(Value::Array(agents)) = result {
                    found = Some(agents.iter().filter_map(Agent::from_json).collect::<Vec<_>>());
                    break;
                }
                cx.background_executor().timer(Duration::from_millis(500)).await;
            }
            let _ = onboarding.update(cx, |onboarding, cx| {
                onboarding.agents.looking = false;
                match found {
                    Some(found) => onboarding.agents.take(found),
                    None => (onboarding.agents.failed, onboarding.agents.failure) = (true, failure.map(SharedString::from)),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn activate_agent(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        if id == "retry" {
            let _ = self.workbench.update(cx, |workbench, cx| workbench.restart_failed_extension_host(window, cx));
            return self.detect_agents(window, cx);
        }
        if id == "sign-in" {
            return self.activate_sign_in(window, cx);
        }
        let (id, toggles) = id.strip_prefix("default-").map_or((id, true), |id| (id, false));
        if toggles {
            self.agents.selection.toggle(id);
        } else {
            self.agents.selection.make_default(id);
        }
        self.sound.switch(self.agents.selection.chosen.contains(id));
    }

    /// Starts the sign-in of the chosen agent that has one here, or gives up the one that runs.
    fn activate_sign_in(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.agents.sign_in == SignIn::InBrowser {
            // The command below then answers that it ended.
            let _ = self.workbench.update(cx, |workbench, cx| drop(workbench.execute_command(CANCEL_SIGN_IN, Vec::new(), window, cx)));
            return;
        }
        let Some(id) = self.agents.to_sign_in().map(|agent| agent.id.clone()) else { return };
        self.agents.sign_in = SignIn::InBrowser;
        let workbench = self.workbench.clone();
        cx.spawn_in(window, async move |onboarding, cx| {
            let mut ask = async |command: &str, arguments: Vec<Value>| {
                let outcome = workbench.update_in(cx, |workbench, window, cx| workbench.execute_command(command, arguments, window, cx)).ok()?;
                match outcome {
                    Outcome::Ready(result) => result.ok(),
                    Outcome::Pending(reply) => reply.await.ok()?.ok(),
                }
            };
            let ended = ask(SIGN_IN, vec![json!({ "id": id })]).await;
            let phase = ended.as_ref().and_then(|state| state["phase"].as_str()).unwrap_or("failed").to_owned();
            let found = if phase == "done" { ask(DETECT, Vec::new()).await } else { None };
            let _ = onboarding.update(cx, |onboarding, cx| {
                onboarding.agents.sign_in = if phase == "failed" { SignIn::Failed } else { SignIn::Idle };
                if let Some(Value::Array(agents)) = found {
                    onboarding.agents.retake(agents.iter().filter_map(Agent::from_json).collect());
                }
                cx.notify();
            });
        })
        .detach();
    }

    /// Hands the choice to the agent extension.
    pub(super) fn finish_agents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.agents.seen || self.agents.found.is_none() {
            return;
        }
        let arguments = json!({ "default": self.agents.selection.default, "selected": self.agents.selection.chosen });
        let _ = self.workbench.update(cx, |workbench, cx| drop(workbench.execute_command(CHOOSE, vec![arguments], window, cx)));
    }

    /// What the user asked for that takes a terminal.
    pub fn terminal_work(&self) -> Vec<Value> {
        self.agents.left_to_run()
    }

    /// The agent's mark, from the extension that knows it, on a tile in the agent's color.
    fn agent_mark(&self, id: &str, size: f32, cx: &Context<Self>) -> AnyElement {
        let text = self.palette(self.clock.now()).text;
        let tile = div().flex_none().size(px(size)).rounded(px(size * 0.24)).flex().items_center().justify_center();
        let mark = size * 0.58;
        let path = self.workbench.upgrade().and_then(|workbench| {
            let extension = workbench.read(cx).extensions.iter().find(|extension| extension.id.eq_ignore_ascii_case("wanda.wanda-agent"))?.location.join(format!("media/agents/{id}.svg"));
            Some(extension)
        });
        match path.zip(brand(id)) {
            Some((path, [from, to, on])) => tile
                .bg(linear_gradient(135., linear_color_stop(rgb(from), 0.), linear_color_stop(rgb(to), 1.)))
                .child(svg().external_path(path.to_string_lossy().into_owned()).flex_none().size(px(mark)).text_color(rgb(on))),
            None => tile.bg(rgba(text, 0.16)).child(self.glyph("terminal", mark, rgba(text, 0.95))),
        }
        .into_any_element()
    }

    pub(super) fn agent_selection(&mut self, now: f32, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        self.agents.seen = true;
        let (width, height): (f32, f32) = (window.viewport_size().width.into(), window.viewport_size().height.into());
        let title = self.step_title(text("whoWith", "Who do you code with?"), text("chooseAgents", "Choose the agents you'd like to use with Wanda."), now, window);
        let palette = self.palette(now);
        let content = match self.agents.found.clone() {
            Some(agents) => self.agent_cards(&agents, [((width - 88.) / 2.).min(356.), (height * 0.095).clamp(54., 74.)], now, cx),
            None if self.agents.failed => {
                let reason = self.agents.failure.clone().map(|reason| note(reason, rgba(palette.muted, 0.6)));
                let retry = self.quiet_button("agent-retry", text("retry", "Look again"), cx);
                div().h(px(200.)).flex().flex_col().items_center().justify_center().gap(px(10.)).child(note(text("agentsFailed", "Wanda could not look for agents right now. You can choose them later in the chat."), rgba(palette.muted, 0.8))).children(reason).child(retry)
            }
            None => div().h(px(200.)).flex().items_center().child(note(text("lookingForAgents", "Looking for your agents…"), rgba(palette.muted, 0.7))),
        };
        let button = self.primary_button(text("continue", "Continue →"), cx);
        page(height).child(title).child(content.flex_none()).child(button).into_any_element()
    }

    /// The agents in two columns of cards of `width` and `height`, and what the choice leads to.
    fn agent_cards(&mut self, agents: &[Agent], [width, height]: [f32; 2], now: f32, cx: &mut Context<Self>) -> Div {
        let palette = self.palette(now);
        let mut cards = Vec::new();
        for agent in agents {
            let id = SharedString::from(format!("agent-{}", agent.id));
            let chosen = self.agents.selection.chosen.contains(&agent.id);
            let is_default = self.agents.selection.default.as_ref() == Some(&agent.id);
            let mark = self.agent_mark(&agent.id, 40., cx);
            let state = match (agent.readiness, chosen) {
                (Readiness::Ready, _) => agent.account.clone().map_or_else(|| text("ready", "Ready to use"), |account| crate::nls::localize_args("rscode/workbench/onboarding#readyWith", "Ready to use · {0}", &[&account]).into()),
                (Readiness::NeedsSignIn, false) => text("needsSignIn", "Needs you to sign in"),
                (Readiness::NeedsSignIn, true) if agent.signs_in_here => text("signInHere", "Sign in below, or later"),
                (Readiness::NeedsSignIn, true) => text("willSignIn", "Signs in after setup"),
                (Readiness::NeedsUpdate, false) => text("needsUpdate", "Needs an update"),
                (Readiness::NeedsUpdate, true) => text("willUpdate", "Updates after setup"),
                (Readiness::NotInstalled, false) => text("notInstalled", "Not installed"),
                (Readiness::NotInstalled, true) => text("willInstall", "Installs after setup"),
            };
            let ready = agent.readiness == Readiness::Ready;
            let (card, face) = self.card(id, agent.name.clone().into(), chosen, STRIP, now, cx);
            let dot = div().size(px(6.)).flex_none().bg(rgba(face.text, if ready { 1. } else { 0.35 }));
            let words = div()
                .w_full()
                .flex()
                .flex_col()
                .gap(px(3.))
                .child(div().truncate().text_size(px(14.)).font_weight(FontWeight::MEDIUM).child(agent.name.clone()))
                .child(div().flex().items_center().gap(px(6.)).text_size(px(12.)).text_color(rgba(face.text, if chosen { 0.85 } else { 0.75 })).child(dot).child(div().truncate().child(state)));
            // The words end before the star and the strip, chosen or not.
            let card = card.w(px(width)).h(px(height)).pl(px(12.)).pr(px(STRIP_WIDTH + 34.)).flex().items_center().gap(px(14.)).child(mark).child(backed(words, face.ground).flex_1().min_w_0());
            // The star of the one new chats start with; a press on another chosen one makes it that.
            let star = chosen.then(|| {
                let id = SharedString::from(format!("agent-default-{}", agent.id));
                let hover = self.touch(Touch::Hover, &id).value(now);
                let star = self.glyph(if is_default { "star-full" } else { "star-empty" }, 13., rgba(face.text, if is_default { 1. } else { 0.55 + 0.45 * hover }));
                let label = crate::nls::localize_args("rscode/workbench/onboarding#makeDefault", "Start new chats with {0}", &[&agent.name]);
                self.pressable(id, label, cx).occlude().absolute().right(px(STRIP_WIDTH + 6.)).top(px(height / 2. - 11.)).size(px(22.)).flex().items_center().justify_center().rounded(px(4.)).bg(face.ground).child(star)
            });
            cards.push(div().relative().child(card).children(star));
        }
        let sign_in = self.agents.to_sign_in().map(|agent| agent.name.clone());
        let sign_in_button = sign_in.as_ref().map(|name| {
            let label = match self.agents.sign_in {
                SignIn::InBrowser => text("cancelSignIn", "Cancel"),
                SignIn::Idle | SignIn::Failed => crate::nls::localize_args("rscode/workbench/onboarding#signInTo", "Sign In to {0}", &[name]).into(),
            };
            self.quiet_button("agent-sign-in", label, cx)
        });
        let selection = &self.agents.selection;
        let remedies: Vec<&str> = agents.iter().filter(|agent| selection.chosen.contains(&agent.id) && !agent.wants_sign_in()).filter_map(Agent::remedy).collect();
        let default = agents.iter().find(|agent| Some(&agent.id) == selection.default.as_ref()).map(|agent| agent.name.as_str());
        let line = match (remedies.is_empty(), default) {
            _ if sign_in.is_some() && self.agents.sign_in == SignIn::InBrowser => text("signInBrowser", "Finish the sign-in in your browser. Wanda never sees your password."),
            _ if sign_in.is_some() && self.agents.sign_in == SignIn::Failed => text("signInFailed", "The sign-in did not finish. Try again, or continue and sign in from the chat."),
            _ if sign_in.is_some() && remedies.is_empty() => text("signInNow", "Sign in now through your browser, or later in the chat."),
            (false, _) => crate::nls::localize_args("rscode/workbench/onboarding#terminalWork", "When setup is done, Wanda opens a terminal and runs: {0}", &[&remedies.join("  ·  ")]).into(),
            (true, Some(name)) => crate::nls::localize_args("rscode/workbench/onboarding#startsWith", "New chats start with {0}. The star changes that.", &[name]).into(),
            (true, None) => text("noAgents", "No agents is fine too. You can add them, or your own, any time."),
        };
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(18.))
            .child(div().flex().flex_wrap().justify_center().gap(px(8.)).max_w(px(730.)).children(cards))
            .child(div().h(px(40.)).child(note(line, rgba(palette.muted, 0.72))))
            .children(sign_in_button)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agents() -> Vec<Agent> {
        let found = json!([
            { "id": "claude", "name": "Claude Code", "install": "i1", "login": "l1", "installed": true, "signedIn": true },
            { "id": "codex", "name": "Codex", "install": "i2", "login": "l2", "installed": true, "signedIn": false },
            { "id": "gemini", "name": "Gemini CLI", "install": "i3", "login": "l3", "installed": true, "outdated": true },
            { "id": "opencode", "name": "OpenCode", "install": "i4", "login": "l4", "installed": false },
            { "id": "custom:mine", "name": "mine", "installed": false },
        ]);
        found.as_array().unwrap().iter().filter_map(Agent::from_json).collect()
    }

    #[test]
    fn an_agent_is_as_ready_as_it_was_found() {
        let agents = agents();
        assert_eq!(agents.iter().map(|agent| agent.readiness).collect::<Vec<_>>(), [Readiness::Ready, Readiness::NeedsSignIn, Readiness::NeedsUpdate, Readiness::NotInstalled, Readiness::NotInstalled]);
        assert_eq!(agents.iter().map(Agent::remedy).collect::<Vec<_>>(), [None, Some("l2"), Some("i3"), Some("i4"), None]);
    }

    /// Nothing is installed or signed in to unless its agent was chosen here.
    #[test]
    fn only_chosen_agents_get_a_terminal() {
        let mut state = Agents::new();
        state.take(agents());
        state.seen = true;
        assert_eq!(state.selection, Selection { chosen: ["claude".to_owned()].into(), default: Some("claude".into()) });
        assert!(state.left_to_run().is_empty());
        state.selection.toggle("opencode");
        state.selection.toggle("codex");
        assert_eq!(state.left_to_run(), [json!({ "id": "codex", "login": true }), json!({ "id": "opencode", "login": false })]);
        state.seen = false;
        assert!(state.left_to_run().is_empty());
    }

    /// Claude Code signs in here, so it neither names a terminal command nor stays the one to sign in once it is ready.
    #[test]
    fn a_chosen_agent_that_can_signs_in_here() {
        let found = |signed_in: bool| vec![Agent::from_json(&json!({ "id": "claude", "name": "Claude Code", "login": "l", "signIn": true, "installed": true, "signedIn": signed_in })).unwrap()];
        let mut state = Agents::new();
        state.take(found(false));
        state.seen = true;
        assert_eq!(state.to_sign_in(), None);
        state.selection.toggle("claude");
        assert_eq!(state.to_sign_in().map(|agent| agent.name.as_str()), Some("Claude Code"));
        assert_eq!(state.left_to_run(), [json!({ "id": "claude", "login": true })]);
        state.retake(found(true));
        assert_eq!((state.to_sign_in(), state.left_to_run()), (None, Vec::new()));
        assert!(state.selection.chosen.contains("claude"));
    }

    #[test]
    fn only_an_agent_with_a_sign_in_of_its_own_offers_it() {
        let mut state = Agents::new();
        state.take(agents());
        state.selection.toggle("codex");
        assert_eq!(state.to_sign_in(), None);
    }

    #[test]
    fn there_is_a_default_while_anything_is_chosen() {
        let mut selection = Selection::default();
        selection.toggle("codex");
        selection.toggle("claude");
        assert_eq!(selection.default.as_deref(), Some("codex"));
        selection.toggle("codex");
        assert_eq!(selection.default.as_deref(), Some("claude"));
        selection.make_default("gemini");
        assert!(selection.chosen.contains("gemini"));
        selection.toggle("gemini");
        selection.toggle("claude");
        assert_eq!(selection, Selection::default());
    }
}
