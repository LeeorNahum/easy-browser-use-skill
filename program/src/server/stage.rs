//! Pages that have to be on screen. Chrome draws a page only while it shows, and Windows starves one that does not when the
//! computer is busy. So a page goes to a window that the helper shows fully transparent, on top, without activating it:
//! nothing is seen, clicks pass through it, and nothing takes the user's focus.
//!
//! A working tab keeps its window for a moment after a step, since a dialog or a prompt can come late, and for as long as one
//! it raised is open, since Chrome takes a prompt away with its page. Any other tab goes back to its place at once.
use super::{
    dialogs::{helper_window, prompt_shape},
    tools::{OP_MS, merge, nothing_done, pick},
    *,
};

/// How long a working tab stays drawn after its last step. A page nobody works in must not look read: a chat marks messages as
/// read, and shows the user as there, for as long as its page shows. So it is out of sight within 4 s of a step.
const LINGER_MS: i64 = 2500;
/// How long it stays drawn for a dialog or a prompt nobody answers
const ANSWER_MS: i64 = 55_000;
/// The extension and the helper each let a window go by themselves some time after this
const RENEW_MS: i64 = 15_000;
/// How long the page that opened a sign-in popup stays drawn after the popup closed, and without a step in either
const POPUP_CLOSED_MS: i64 = 5000;
const POPUP_IDLE_MS: i64 = 60_000;

/// When a page that cannot be put on screen stops a step
#[derive(PartialEq, Clone, Copy)]
pub enum Unless {
    /// The step runs all the same
    Never,
    /// Only an extension without that ability lets it run all the same
    Unsupported,
    Always,
}

/// A popup an agent's working page opened, most often to sign in. Some sites close their storage the moment the page behind it is
/// hidden, and lose the sign-in the popup sends them. So that page stays drawn until a moment after the popup closed.
pub struct Popup {
    pub profile: String,
    pub opener: i64,
    /// When either page was last used, as far as the pages' own records no longer say
    pub used: i64,
    pub closed: Option<i64>,
}

/// A page that is drawn
pub struct Stage {
    profile: Profile,
    /// What the extension said of its window
    window: Value,
    /// The helper's name for that window, and the helper that knows it. Null without a helper.
    token: RefCell<Value>,
    helper: Cell<Option<u32>>,
    /// The page was seen drawn. Until then the window may need another light.
    seen: Cell<bool>,
    steps: Cell<u32>,
    /// When the last step ended, and when the hold was last renewed
    left: Cell<i64>,
    renewed: Cell<i64>,
    /// When a dialog or a prompt was last seen waiting there. What it was answered reaches the page a moment later.
    waited: Cell<i64>,
    /// Being looked after now
    tended: Cell<bool>,
    /// Which light of its window is this page's, as `light` counts them
    light: Cell<u64>,
}

impl Server {
    /// A step that only an extension without that ability runs undrawn
    pub async fn on_screen<T>(&self, tab: i64, run: impl Future<Output = Result<T, ToolError>>) -> Result<T, ToolError> {
        self.staged(tab, |_| run, Unless::Unsupported).await
    }

    /// A load or a read. The page of a working tab is drawn for it, so a busy computer does not starve it. The user's own tab and
    /// one shown to them stay as they are, and without the helper every tab does, since nothing could draw it out of sight.
    pub async fn drawn_if_working(&self, tab: i64, run: impl Future<Output = Answer>) -> Answer {
        if Helper::supported() && self.is_working(tab) { self.staged(tab, |_| run, Unless::Never).await } else { run.await }
    }

    /// An action on a tab the agent works in or showed. A page that is not drawn gets no frames, and a menu or a dialog that
    /// finishes opening in one never does, so the page is drawn while the action runs and while what followed is read. The
    /// action runs once, drawn or not. The user's own tab stays where it is.
    pub async fn drawn_if_ours(&self, tab: i64, run: impl Future<Output = Answer>) -> Answer {
        let ours = self.book.borrow().owners.contains_key(&tab);
        if Helper::supported() && ours { self.staged(tab, |_| run, Unless::Never).await } else { run.await }
    }

    /// The step gets the helper's name for the window the page is drawn in, or null when the page shows anyway. It runs at most
    /// once. unless says when a page that cannot be put on screen stops it.
    pub async fn staged<T, F: Future<Output = Result<T, ToolError>>>(&self, tab: i64, run: impl FnOnce(Value) -> F, unless: Unless) -> Result<T, ToolError> {
        self.draw_opener(tab).await;
        let stage = match self.draw(tab).await {
            Ok(stage) => stage,
            Err(error) if unless == Unless::Never || (unless == Unless::Unsupported && error.code == "UNSUPPORTED") => {
                log!("the page of t{tab} was not drawn for a step: {} {}", error.code, error.detail);
                None
            }
            // The step has not begun. Whether the call did something before it is known too.
            Err(error) if error.code == "TIMEOUT" => {
                log!("the page of t{tab} was not drawn in time: {}", error.detail);
                return Err(if nothing_done() { ToolError::new("PAGE_NOT_DRAWN", "") } else { ToolError::new("TIMEOUT", crate::text::phrase("page.not_drawn", &[])) });
            }
            Err(error) => return Err(error),
        };
        let Some(stage) = stage else { return run(Value::Null).await };
        let token = stage.token.borrow().clone();
        let result = run(token).await;
        self.step_done(tab, &stage).await;
        result
    }

    // ---------- a page and the popup it opened ----------

    pub fn popup_opened(&self, popup: i64, opener: i64) {
        if !self.is_working(opener) || self.popups.borrow().contains_key(&popup) {
            return;
        }
        self.popups.borrow_mut().insert(popup, Popup { profile: self.profile_id(), opener, used: now_ms(), closed: None });
        self.save();
        // One that comes late can find the page out of sight already
        let me = self.rc();
        self.spawn_here(async move { with_deadline(now_ms() + 20_000, me.draw_opener(popup)).await });
    }
    /// After a break in the connection, or a server that ended, the pages that wait for their popups are drawn again
    pub async fn resume_popups(&self) {
        let here = self.profile_id();
        let mine = || self.popups.borrow().iter().filter(|(_, p)| p.profile == here && p.closed.is_none()).map(|(tab, p)| (*tab, p.opener)).collect::<Vec<_>>();
        if mine().is_empty() {
            return;
        }
        with_deadline(now_ms() + 30_000, async {
            // Popups that closed meanwhile leave the list with this
            let _ = self.ask("tabs.list", json!({}), 10_000).await;
            for (popup, opener) in mine() {
                if self.waits_for_popup(opener) {
                    self.draw_opener(popup).await;
                }
            }
        })
        .await;
    }
    /// A tab that is gone, which may be a popup or have one
    pub fn popup_closed(&self, tab: i64) {
        let used = self.book.borrow().owners.get(&tab).and_then(|o| o.used);
        let mut popups = self.popups.borrow_mut();
        popups.retain(|_, p| p.opener != tab && p.closed.is_none_or(|at| now_ms() - at < POPUP_CLOSED_MS));
        if let Some(popup) = popups.get_mut(&tab) {
            popup.used = popup.used.max(used.unwrap_or(0));
            popup.closed = Some(now_ms());
        }
    }
    /// Whether a page stays drawn for the popup it opened
    fn waits_for_popup(&self, tab: i64) -> bool {
        let busy = |tab: &i64| self.calls_on.borrow().contains_key(tab);
        let used = |tab: &i64| self.book.borrow().owners.get(tab).and_then(|o| o.used).unwrap_or(0);
        self.popups.borrow().iter().any(|(popup, p)| {
            let used = p.used.max(used(popup)).max(used(&tab));
            p.opener == tab && p.closed.is_none_or(|at| now_ms() - at < POPUP_CLOSED_MS) && (busy(&tab) || busy(popup) || now_ms() - used < POPUP_IDLE_MS)
        })
    }
    /// A step in a popup has the page that opened it drawn again first. One the user has selected in their own window is left alone.
    pub async fn draw_opener(&self, popup: i64) {
        let opener = self.popups.borrow().get(&popup).filter(|p| p.closed.is_none()).map(|p| p.opener);
        let Some(opener) = opener.filter(|o| Helper::supported() && self.is_working(*o)) else { return };
        if !self.stages.borrow().contains_key(&opener) && self.selected_in_users_window(opener).await {
            return;
        }
        // Tried twice. Few sites need it, so the step goes on without it rather than hold up every sign-in.
        for _ in 0..2 {
            match Box::pin(self.draw(opener)).await {
                Ok(Some(stage)) => return self.step_done(opener, &stage).await,
                Ok(None) => return,
                Err(error) => log!("the page of t{opener}, which opened t{popup}, was not drawn: {} {}", error.code, error.detail),
            }
        }
    }
    async fn selected_in_users_window(&self, tab: i64) -> bool {
        let Ok(answer) = self.ask("tabs.list", json!({}), 5000).await else { return true };
        let windows = answer["windows"].as_array().into_iter().flatten().filter(|w| w["stage"] != true && w["type"] != "popup");
        windows.flat_map(|w| w["tabs"].as_array().into_iter().flatten()).any(|t| t["id"] == tab && t["active"] == true)
    }

    /// Prompts that wait in the window a tab's page is drawn in. One can come seconds after the action that asked for it.
    pub fn prompts_on(&self, tab: i64) -> Vec<Value> {
        let window = self.stages.borrow().get(&tab).and_then(|s| s.window["windowId"].as_i64());
        self.dialogs.waiting_in(window).iter().map(|d| prompt_shape(&d.data)).collect()
    }

    /// Permissions Chrome still asks for on a page that is about to go. Chrome counts each as ignored, also when the prompt is out of
    /// sight, and after the fourth it refuses the site without asking for a week, so the agent hears of it.
    pub fn asking_on(&self, tab: i64) -> Vec<Value> {
        let window = self.stages.borrow().get(&tab).and_then(|s| s.window["windowId"].as_i64());
        self.dialogs.waiting_in(window).iter().filter(|d| d.asks_permission()).map(|d| prompt_shape(&d.data)).collect()
    }

    /// Puts a tab's page on screen for a step, or counts the step in where it is already. None when the page shows anyway.
    async fn draw(&self, tab: i64) -> Result<Option<Rc<Stage>>, ToolError> {
        let turn = self.stage_turns.borrow_mut().entry(tab).or_default().clone();
        let _turn = turn.lock().await;
        let known = self.stages.borrow().get(&tab).cloned();
        if let Some(stage) = known {
            if stage.helper.get() == self.helper.pid() || stage.token.borrow().is_null() {
                let token = stage.token.borrow().clone();
                if stage.seen.get() || self.show_on(tab, &stage.window, token.clone()).await.is_ok() {
                    stage.seen.set(true);
                    stage.light.set(self.light_of(&token));
                    stage.steps.set(stage.steps.get() + 1);
                    self.dialogs.moved(tab, stage.window["windowId"].as_i64());
                    self.renew(tab, &stage).await;
                    return Ok(Some(stage));
                }
            }
            // The helper that drew it is gone, and the next one put the window back
            self.forget_stage(tab, &stage).await;
        }
        // Without the helper a working tab is beside the user's own, and goes back there
        let working = Helper::supported() && self.is_working(tab);
        let mut again = false;
        loop {
            let stage = self.take_stage(json!({ "id": tab, "agentTab": working, "noHelper": !Helper::supported() })).await?;
            if stage["onScreen"] == true {
                return Ok(None);
            }
            match self.show_on(tab, &stage, Value::Null).await {
                Ok(token) => {
                    let light = self.light_of(&token);
                    let stage = Rc::new(Stage { profile: self.here().unwrap_or_default(), window: stage, token: RefCell::new(token), helper: Cell::new(self.helper.pid()), seen: Cell::new(true), steps: Cell::new(1), left: Cell::new(now_ms()), renewed: Cell::new(now_ms()), waited: Cell::new(0), tended: Cell::new(false), light: Cell::new(light) });
                    self.stages.borrow_mut().insert(tab, stage.clone());
                    return Ok(Some(stage));
                }
                Err((error, token)) => {
                    self.leave_stage(json!({ "id": tab }), &token, self.light_of(&token)).await;
                    // A window of the user's is found by its title, which can change between two looks
                    if again || !["NO_WINDOW", "AMBIGUOUS"].contains(&error.code.as_str()) {
                        return Err(error);
                    }
                    again = true;
                }
            }
        }
    }

    /// token is of the light the window has already
    async fn show_on(&self, tab: i64, stage: &Value, mut token: Value) -> Result<Value, (ToolError, Value)> {
        // What the page raises now comes from the window it is drawn in
        self.dialogs.moved(tab, stage["windowId"].as_i64());
        for attempt in 1..=3 {
            if Helper::supported() && (attempt > 1 || token.is_null()) {
                token = self.light(stage, &token).await.map_err(|error| (error, token.clone()))?;
            }
            let shown = self.ask("stage.show", json!({ "id": tab }), 5000).await.map_err(|error| (error, token.clone()))?;
            if shown["visible"] != false {
                return Ok(token);
            }
            log!("the page of t{tab} was not drawn yet, attempt {attempt}");
        }
        Err((ToolError::new("NOT_VISIBLE", format!("Chrome did not draw the page of t{tab}.")), token))
    }

    async fn step_done(&self, tab: i64, stage: &Rc<Stage>) {
        stage.steps.set(stage.steps.get() - 1);
        stage.left.set(now_ms());
        if stage.steps.get() == 0 && !(Helper::supported() && self.is_working(tab)) {
            self.clear_stage(tab).await;
            self.dialogs.moved(tab, None);
        }
    }

    /// Lets a tab's window go unless a step runs in it
    pub async fn clear_stage(&self, tab: i64) {
        let turn = self.stage_turns.borrow_mut().entry(tab).or_default().clone();
        let _turn = turn.lock().await;
        let idle = self.stages.borrow().get(&tab).filter(|s| s.steps.get() == 0).cloned();
        if let Some(stage) = idle {
            self.forget_stage(tab, &stage).await;
        }
    }
    async fn forget_stage(&self, tab: i64, stage: &Rc<Stage>) {
        self.stages.borrow_mut().remove(&tab);
        let token = stage.token.borrow().clone();
        self.leave_stage(json!({ "id": tab }), &token, stage.light.get()).await;
    }

    async fn renew(&self, tab: i64, stage: &Stage) {
        if now_ms() - stage.renewed.get() < RENEW_MS {
            return;
        }
        stage.renewed.set(now_ms());
        let _ = self.ask("stage.take", json!({ "id": tab, "agentTab": self.is_working(tab), "noHelper": !Helper::supported() }), 5000).await;
        let token = stage.token.borrow().clone();
        if !token.is_null() {
            let _ = self.helper.request("window.keep", json!({ "token": token }), 5000, None).await;
        }
    }

    /// Looks after the drawn pages: lets go of those whose step is over, and keeps those a dialog or a prompt still waits in. Each
    /// by itself, so one page that takes its time holds up no other.
    pub fn tend_stages(&self) {
        let all: Vec<(i64, Rc<Stage>)> = self.stages.borrow().iter().filter(|(_, s)| !s.tended.replace(true)).map(|(tab, stage)| (*tab, stage.clone())).collect();
        for (tab, stage) in all {
            let me = self.rc();
            spawn_local(async move {
                with_deadline(now_ms() + 30_000, me.within(stage.profile.clone(), me.tend_stage(tab, &stage))).await;
                stage.tended.set(false);
            });
        }
    }
    async fn tend_stage(&self, tab: i64, stage: &Stage) {
        if stage.steps.get() > 0 {
            return self.renew(tab, stage).await;
        }
        let idle = now_ms() - stage.left.get();
        let waiting = self.dialogs.waiting_in(stage.window["windowId"].as_i64());
        if self.waits_for_popup(tab) && stage.window["window"]["own"] != true {
            // A helper that ended took the light with it
            if stage.helper.get() == self.helper.pid() {
                self.renew(tab, stage).await;
            } else if let Ok(Some(stage)) = self.draw(tab).await {
                self.step_done(tab, &stage).await;
            }
        } else if !waiting.is_empty() && idle < ANSWER_MS {
            stage.waited.set(now_ms());
            self.renew(tab, stage).await;
        } else if idle >= LINGER_MS && now_ms() - stage.waited.get() >= LINGER_MS {
            // Nobody sees what is left there, so it is not left open
            for dialog in waiting.iter().filter(|d| ["save", "open"].contains(&d.kind())) {
                let _ = self.helper.request("file_dialog.cancel", json!({ "dialog": dialog.id(), "window": dialog.owner() }), 5000, None).await;
            }
            self.clear_stage(tab).await;
        }
    }

    /// A tab that closed leaves its window free
    pub fn tab_left(&self, tab: i64, stage: &Rc<Stage>) {
        let (me, token, light) = (self.rc(), stage.token.borrow().clone(), stage.light.get());
        self.spawn_here(async move { me.leave_stage(json!({ "id": tab }), &token, light).await });
    }

    /// A profile's extension is gone, and with it what it said of its windows
    pub fn drop_stages(&self, profile: &str) {
        let tokens: Vec<Value> = self.stages.borrow_mut().extract_if(|_, stage| stage.profile.id == profile).map(|(_, stage)| stage.token.borrow().clone()).collect();
        let me = self.rc();
        spawn_local(async move {
            for token in tokens.into_iter().filter(|t| !t.is_null()) {
                let _ = me.helper.request("window.unlight", json!({ "token": token }), 5000, None).await;
            }
        });
    }

    /// Holds a window for agents that no other tab holds, for a tab or, without an id, for one about to open. The helper keeps a
    /// new one out of sight from the moment Chrome makes it.
    async fn take_stage(&self, params: Value) -> Answer {
        // Nothing was done in a page yet when this takes too long, and the agent hears that
        let no_window = |error: ToolError| if error.code == "TIMEOUT" { ToolError::new("NO_AGENT_WINDOW", "") } else { error };
        let end = now_ms() + 15_000.min(ms_left());
        while now_ms() < end {
            let answer = self.ask("stage.take", params.clone(), 10_000).await.map_err(no_window)?;
            if answer["needsWindow"] != true {
                return Ok(answer);
            }
            // One whose step is over for a second goes to the next, rather than a window for each
            let here = self.here().unwrap_or_default();
            let idle = self.stages.borrow().iter().find(|(tab, s)| s.profile.is(&here) && !self.waits_for_popup(**tab) && s.steps.get() == 0 && now_ms() - s.left.get() > 1000 && s.window["popup"] != true && s.window["window"]["own"] != true && self.dialogs.waiting_in(s.window["windowId"].as_i64()).is_empty()).map(|(tab, _)| *tab);
            if let Some(tab) = idle {
                self.clear_stage(tab).await;
                continue;
            }
            // One new window at a time. Another call may have made one, or let one go, meanwhile.
            let Ok(_one) = self.new_stage.try_lock() else {
                drop(self.new_stage.lock().await);
                continue;
            };
            // Made minimized, since Chrome shows a new window before it lets anyone change its look
            self.helper.request("window.expect", json!({ "chromes": self.chromes() }), 5000, None).await.map_err(no_window)?;
            let new = self.ask("stage.new", json!({ "state": "minimized" }), 10_000).await.map_err(no_window)?;
            self.stage_windows.borrow_mut().extend(new["windowId"].as_i64());
        }
        Err(ToolError::new("NO_AGENT_WINDOW", ""))
    }

    /// The Chromes with a connected extension, by process id. Only their new windows can be for agents. Empty when one of them is not
    /// known, and then the helper looks at every Chrome's.
    fn chromes(&self) -> Vec<u32> {
        let all: Vec<u32> = self.exts.borrow().iter().map(|e| e.conn.chrome.get()).collect();
        if all.contains(&0) { vec![] } else { all }
    }

    /// Has the helper draw a window out of sight, and gives its name for it
    async fn light(&self, stage: &Value, token: &Value) -> Answer {
        // The helper knows a window it has seen by its own id, and otherwise the extension's by their title and the user's by title
        // and place. Chrome's window id would read as the helper's.
        let popup = stage["window"]["id"].as_i64().filter(|_| stage["popup"] == true);
        if let Some(popup) = popup {
            self.popup_window(popup).await?;
        }
        let window = match self.dialogs.native_window(stage["windowId"].as_i64().or(stage["window"]["id"].as_i64()).unwrap_or(-1)) {
            Some(native) => json!({ "id": native, "own": stage["window"]["own"] }),
            None => merge(helper_window(&stage["window"]), pick(&stage["window"], &["title", "own"])),
        };
        let lit = self.helper.request("window.light", json!({ "window": window, "token": token, "chromes": self.chromes() }), 5000, None).await?;
        self.dialogs.drawn(lit["token"].as_i64(), stage["windowId"].as_i64().or(stage["window"]["id"].as_i64()));
        if let Some(window) = lit["token"].as_i64() {
            *self.lights.borrow_mut().entry(window).or_insert(0) += 1;
        }
        Ok(lit["token"].clone())
    }
    /// How often a window has been lit, which tells one page's light from the next one's in the same window
    fn light_of(&self, token: &Value) -> u64 {
        token.as_i64().and_then(|window| self.lights.borrow().get(&window).copied()).unwrap_or(0)
    }

    /// Lets a window go and puts its light out, outside the call's own time, which may be over. The extension frees the window of a
    /// tab that closed at once, so by now another page can be drawn in it, whose light stays on.
    async fn leave_stage(&self, held: Value, token: &Value, light: u64) {
        with_deadline(now_ms() + 10_000, async {
            if self.ext().is_some()
                && let Err(error) = self.ask("stage.release", held.clone(), 5000).await
            {
                log!("a page could not be put back: {held} {}", error.detail);
            }
            if !token.is_null()
                && self.light_of(token) == light
                && let Err(error) = self.helper.request("window.unlight", json!({ "token": token }), 5000, None).await
            {
                // A helper that did not answer was ended, and the next one puts the window back as it starts
                log!("a window could not be put back yet: {}", error.detail);
            }
        })
        .await;
    }

    /// Has the extension move a page that opened in the user's window to the agents'
    pub fn move_in(&self, tab: i64) {
        let me = self.rc();
        if Helper::supported() {
            self.spawn_here(async move {
                let moved = with_deadline(now_ms() + 20_000, me.staged(tab, |_| async { Ok(()) }, Unless::Always)).await;
                if let Err(error) = moved {
                    log!("t{tab} stayed in the user's window: {} {}", error.code, error.detail);
                }
            });
        }
    }

    /// Opens a working tab in a window that is drawn while the page loads. Without the helper nothing could keep that window out of
    /// sight, so the tab opens beside the user's own, unselected.
    pub async fn open_drawn(&self, params: Value) -> Answer {
        if !Helper::supported() {
            return self.ask("tabs.open", merge(params, json!({ "place": "user", "front": false, "newWindow": false })), OP_MS).await;
        }
        let params = merge(params, json!({ "place": "agents" }));
        // Both steps that need the helper come before the page is opened, and one that did not answer in time was ended
        let starting = |error: ToolError| if ["HELPER_UNAVAILABLE", "TIMEOUT"].contains(&error.code.as_str()) { ToolError::new("HELPER_STARTING", error.detail) } else { error };
        let stage = self.take_stage(json!({ "noHelper": false })).await.map_err(starting)?;
        let window = pick(&stage, &["windowId"]);
        let lit = self.light(&stage, &Value::Null).await.map_err(starting);
        let result = match &lit {
            Ok(_) => self.ask("tabs.open", merge(params, window.clone()), OP_MS).await,
            Err(error) => Err(error.clone()),
        };
        let token = lit.unwrap_or_default();
        let light = self.light_of(&token);
        match result.as_ref().ok().and_then(|r| r["id"].as_i64()) {
            // It stays drawn for the first look at the page, as after any step
            Some(tab) => {
                let stage = Stage { profile: self.here().unwrap_or_default(), window: stage, token: RefCell::new(token), helper: Cell::new(self.helper.pid()), seen: Cell::new(false), steps: Cell::new(0), left: Cell::new(now_ms()), renewed: Cell::new(now_ms()), waited: Cell::new(0), tended: Cell::new(false), light: Cell::new(light) };
                self.stages.borrow_mut().insert(tab, Rc::new(stage));
            }
            None => self.leave_stage(window, &token, light).await,
        }
        result
    }
}
