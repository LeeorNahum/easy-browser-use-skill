//! Chrome's own dialogs and prompts, which the desktop helper sees: which agent's action raised each one, the automatic
//! answer to a Save As an action's download raised, and what the agent hears about the rest.
use super::*;
use crate::{files, render, sys};
use std::path::Path;

/// How long a call waits for its automatic Save As answer
const AUTO_SAVE_MS: i64 = 12_000;

#[derive(Clone, PartialEq)]
enum Handled {
    No,
    /// A call that waits for it answers it
    Claimed,
    Pending,
    Saved(Value),
    Failed(String),
}

/// A dialog the helper saw that is still open
pub struct Dialog {
    pub data: Value,
    /// When it was first seen. 0 when the helper found it already open, so it is older than any action.
    at: i64,
    handled: RefCell<Handled>,
    window: Cell<Option<i64>>,
    action: RefCell<Option<Rc<Action>>>,
    /// Named later in its window, possibly raised by another agent sharing it
    unclaimed: Cell<bool>,
}

/// An agent's action in flight that may raise a dialog
pub struct Action {
    session: String,
    tab: i64,
    window: i64,
    /// The window its page was moved to so it could be drawn
    moved: Cell<Option<i64>>,
    at: Option<i64>,
    started: i64,
    until: Cell<i64>,
    dialogs: RefCell<Vec<Rc<Dialog>>>,
    /// The action has run, and its effect says whether Chrome started a download
    settled: Cell<bool>,
    started_download: Cell<bool>,
    asked_for_file: Cell<bool>,
    /// Its call gathers the result, so a dialog that appears now is named in the next result from this window
    closed: Cell<bool>,
}

pub struct Waiter {
    kind: &'static str,
    session: String,
    tab: i64,
    /// The Chrome window and the moment the press goes to. None until then, so nothing that appears earlier counts.
    armed: Cell<Option<(i64, i64)>>,
    found: RefCell<Option<oneshot::Sender<Rc<Dialog>>>>,
}

#[derive(Default)]
pub struct Dialogs {
    seen: RefCell<Vec<Rc<Dialog>>>,
    waiters: RefCell<Vec<Rc<Waiter>>>,
    expecting: RefCell<Vec<Rc<Action>>>,
    /// Chrome's id for each window the helper drew a page in, by the helper's own name for it
    drawn_in: RefCell<HashMap<i64, i64>>,
    /// The helper that was asked last
    helper: Cell<Option<u32>>,
    /// Prompts no single action could claim, by Chrome window
    unclaimed: RefCell<HashMap<i64, Vec<Rc<Dialog>>>>,
}

impl Waiter {
    /// From this moment on, a dialog of its kind in this Chrome window is the one waited for
    pub fn arm(&self, window: i64, at: i64) {
        self.armed.set(Some((window, at)));
    }
}

/// A wait for a dialog of one kind. Dropping it stops the wait, so it never takes the next dialog.
pub struct Waiting<'a> {
    dialogs: &'a Dialogs,
    waiter: Rc<Waiter>,
    found: oneshot::Receiver<Rc<Dialog>>,
}
impl Waiting<'_> {
    pub fn waiter(&self) -> Rc<Waiter> {
        self.waiter.clone()
    }
    pub async fn dialog(&mut self, limit: i64) -> Option<Rc<Dialog>> {
        timeout(ms(limit), &mut self.found).await.ok()?.ok()
    }
    /// The same, with the time counted from the press, which can wait a while for the user's hands to rest
    pub async fn dialog_after_press(&mut self, limit: i64) -> Option<Rc<Dialog>> {
        while self.waiter.armed.get().is_none() {
            sleep(ms(50)).await;
        }
        self.dialog(limit.min(ms_left() - 12_000)).await
    }
}
impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.dialogs.waiters.borrow_mut().retain(|w| !Rc::ptr_eq(w, &self.waiter));
    }
}

impl Dialog {
    pub fn id(&self) -> i64 {
        self.data["id"].as_i64().unwrap_or(0)
    }
    pub fn kind(&self) -> &str {
        self.data["kind"].as_str().unwrap_or("")
    }
    /// A site asking for a permission, as Chrome words it in English. In another language it is a prompt like any other.
    pub fn asks_permission(&self) -> bool {
        self.kind() == "prompt" && self.data["title"].as_str().is_some_and(|t| t.trim_end().ends_with("wants to"))
    }
    /// Its window as the helper names it
    pub fn owner(&self) -> &Value {
        &self.data["window"]["id"]
    }
    fn key(&self) -> String {
        format!("{}|{}", render::line(&self.data["title"]), prompt_text(&self.data))
    }
}

impl Dialogs {
    pub fn drawn(&self, native: Option<i64>, window: Option<i64>) {
        if let (Some(native), Some(window)) = (native, window) {
            self.drawn_in.borrow_mut().insert(native, window);
        }
    }
    /// A tab that is gone raises nothing more
    pub fn tab_gone(&self, tab: i64) {
        self.expecting.borrow_mut().retain(|a| a.tab != tab);
    }
    /// Chrome's id for a window the helper knows, and the other way round
    fn known_window(&self, native: &Value) -> Option<i64> {
        self.drawn_in.borrow().get(&native.as_i64()?).copied()
    }
    /// A helper that started anew names windows the same, but has forgotten which are agents'
    pub fn helper_knows(&self, helper: Option<u32>) -> bool {
        self.helper.replace(helper) == helper
    }
    pub fn native_window(&self, window: i64) -> Option<i64> {
        self.drawn_in.borrow().iter().find(|(_, w)| **w == window).map(|(native, _)| *native)
    }
    /// The page an action runs on now shows in this window, or, with None, is back in its own
    pub fn moved(&self, tab: i64, window: Option<i64>) {
        for waiter in self.waiters.borrow().iter().filter(|w| w.tab == tab) {
            if let (Some((_, since)), Some(window)) = (waiter.armed.get(), window) {
                waiter.arm(window, since);
            }
        }
        self.expecting.borrow().iter().filter(|a| a.tab == tab && !a.settled.get()).for_each(|a| a.moved.set(window));
    }
    /// What still waits for an answer in a Chrome window
    pub fn waiting_in(&self, window: Option<i64>) -> Vec<Rc<Dialog>> {
        let waits = |d: &&Rc<Dialog>| window.is_some() && d.window.get() == window && matches!(*d.handled.borrow(), Handled::No | Handled::Pending | Handled::Claimed) && (d.kind() != "prompt" || is_prompt(&d.data));
        self.seen.borrow().iter().filter(waits).cloned().collect()
    }
    /// Chrome started again, so its window ids mean other windows
    pub fn forget_windows(&self) {
        self.drawn_in.borrow_mut().clear();
    }
    pub fn answering(&self) -> bool {
        self.seen.borrow().iter().any(|d| *d.handled.borrow() == Handled::Pending)
    }
    /// What status names: dialogs nobody answers, and prompts that ask something
    pub fn open(&self) -> Vec<Value> {
        self.seen.borrow().iter().filter(|d| *d.handled.borrow() == Handled::No && (d.kind() != "prompt" || is_prompt(&d.data))).map(|d| prompt_shape(&d.data)).collect()
    }
    /// The wait takes nothing until its waiter is armed
    pub fn wait_for(&self, kind: &'static str, session: &str, tab: i64) -> Waiting<'_> {
        let (send, found) = oneshot::channel();
        let waiter = Rc::new(Waiter { kind, session: session.into(), tab, armed: Cell::new(None), found: RefCell::new(Some(send)) });
        self.waiters.borrow_mut().push(waiter.clone());
        Waiting { dialogs: self, waiter, found }
    }
}

// ---------- shapes ----------

/// The whole text a prompt shows, since its title alone can stop mid-sentence ("... wants to"). Each line once, and none
/// that only repeats the title, so the agent reads the question a single time.
fn prompt_text(p: &Value) -> String {
    let title = p["title"].as_str().unwrap_or("").trim();
    let lines: Vec<&str> = match &p["text"] {
        Value::Array(lines) => lines.iter().filter_map(Value::as_str).collect(),
        Value::String(line) => vec![line],
        _ => vec![],
    };
    let mut once: Vec<&str> = Vec::new();
    for line in lines.into_iter().map(str::trim).filter(|l| !l.is_empty() && *l != title) {
        if !once.contains(&line) {
            once.push(line);
        }
    }
    once.join(" ")
}

/// One shape for a prompt wherever an agent sees it: its kind, title, the rest of its text once, its buttons, its window,
/// and the id prompts.press takes
pub fn prompt_shape(p: &Value) -> Value {
    let mut shape = json!({ "kind": p["kind"], "title": p["title"] });
    let text = prompt_text(p);
    if !text.is_empty() {
        shape["text"] = json!(text);
    }
    if p["buttons"].as_array().is_some_and(|b| !b.is_empty()) {
        shape["buttons"] = p["buttons"].clone();
    }
    if p["window"]["title"].as_str().is_some_and(|t| !t.is_empty()) {
        shape["window"] = p["window"]["title"].clone();
    }
    if !p["id"].is_null() {
        shape["id"] = p["id"].clone();
    }
    shape
}

/// A prompt is something that asks: it has buttons to answer with. Chrome's download list and its items are not.
pub fn is_prompt(p: &Value) -> bool {
    let said = format!("{} {}", p["title"].as_str().unwrap_or(""), prompt_text(p)).to_lowercase();
    p["buttons"].as_array().is_some_and(|b| !b.is_empty()) && !said.contains("download history") && !said.contains("recent downloads") && said.trim() != "downloads"
}

/// Whether a Chrome window the helper describes ({ id, title, rect: [left, top, width, height] in pixels, minimized }) is
/// the window the extension describes, in CSS pixels, with its state and its active tab's title. A Save As belongs to
/// the browser window, whichever tab raised it, so the window's active tab is what its title shows. Bounds are
/// compared at the display scales Windows offers, as the helper does. A minimized window has no bounds worth
/// comparing, so both sides must say minimized instead.
fn same_window(seen: &Value, window: &Value) -> bool {
    let (Some(title), Some(active)) = (seen["title"].as_str(), window["activeTabTitle"].as_str()) else { return false };
    if !title.starts_with(&format!("{active} - ")) {
        return false;
    }
    if seen["minimized"] == true || window["state"] == "minimized" {
        return seen["minimized"] == true && window["state"] == "minimized";
    }
    let bounds: Vec<(f64, f64)> = ["left", "top", "width", "height"].iter().enumerate().filter_map(|(i, side)| Some((seen["rect"][i].as_f64()?, window[*side].as_f64()?))).collect();
    bounds.len() == 4 && [1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5, 3.0].iter().any(|scale| bounds.iter().all(|(a, b)| (a - b * scale).abs() <= 12.0))
}

/// A window from tabs.list as the helper can find it. The tab titles in tab-bar order let the helper tell apart windows
/// with the same title and bounds.
pub fn describe_window(w: &Value) -> Value {
    let tabs = w["tabs"].as_array().cloned().unwrap_or_default();
    let active = tabs.iter().find(|t| t["active"] == true).map(|t| t["title"].clone()).unwrap_or(Value::Null);
    json!({
        "windowId": w["id"], "left": w["left"], "top": w["top"], "width": w["width"], "height": w["height"], "state": w["state"], "activeTabTitle": active,
        "tabs": tabs.iter().map(|t| t["title"].as_str().unwrap_or("")).collect::<Vec<_>>(),
    })
}

/// The helper takes a window as its own id, or as bounds and a title. Chrome's ids mean nothing to it.
pub fn helper_window(window: &Value) -> Value {
    if window["native"].is_number() {
        return window["native"].clone();
    }
    let mut out = json!({});
    for key in ["left", "top", "width", "height", "activeTabTitle", "tabs"] {
        if !window[key].is_null() {
            out[key] = window[key].clone();
        }
    }
    out
}

impl Server {
    /// The windows of every connected profile
    pub async fn all_windows(&self, limit: i64) -> Result<Vec<Value>, ToolError> {
        let all: Vec<Profile> = self.exts.borrow().iter().map(|e| e.profile.borrow().clone()).collect();
        let mut windows = Vec::new();
        for profile in all {
            windows.extend(self.within(profile, self.windows(limit)).await?);
        }
        Ok(windows)
    }

    /// The Chrome windows as the helper can find them, read fresh, since other agents' tabs change a window's title
    async fn windows(&self, limit: i64) -> Result<Vec<Value>, ToolError> {
        Ok(self.ask("tabs.list", json!({}), limit).await?["windows"].as_array().cloned().unwrap_or_default())
    }

    async fn tabs_window(&self, tab: i64) -> Result<Option<Value>, ToolError> {
        let windows = self.windows(15_000).await?;
        Ok(windows.iter().find(|w| w["tabs"].as_array().is_some_and(|tabs| tabs.iter().any(|t| t["id"] == tab))).map(describe_window))
    }
    /// The id of the Chrome window a tab is in
    pub async fn window_id_of(&self, tab: i64) -> Result<i64, ToolError> {
        self.tabs_window(tab).await?.and_then(|w| w["windowId"].as_i64()).ok_or_else(|| ToolError::new("TAB_NOT_FOUND", format!("t{tab} is closed.")))
    }
    /// The Chrome window a tab is in, as the helper can find it
    pub async fn window_of(&self, tab: i64) -> Answer {
        let window = self.tabs_window(tab).await?;
        if let Some(native) = window.as_ref().and_then(|w| self.dialogs.native_window(w["windowId"].as_i64()?)) {
            return Ok(json!({ "native": native }));
        }
        window
            .filter(|w| w["activeTabTitle"].is_string() && (w["state"] == "minimized" || ["left", "top", "width", "height"].iter().all(|side| w[*side].is_number())))
            .ok_or_else(|| ToolError::new("DIALOG_UNANSWERED", format!("The Chrome window of t{tab} could not be identified, so no dialog was answered for it.")))
    }

    /// Which Chrome window owns a dialog. None unless exactly one matches.
    pub async fn window_of_dialog(&self, dialog: &Value) -> Option<i64> {
        if dialog["window"].is_null() {
            return None;
        }
        // Known for certain where the helper drew the page itself. Elsewhere the title and the place tell.
        if let Some(window) = self.dialogs.known_window(&dialog["window"]["id"]) {
            return Some(window);
        }
        // The user's Chrome can take several seconds to answer when it is busy, and a timeout here would leave a Save As
        // unseen
        match self.all_windows(15_000).await {
            Ok(windows) => {
                let hits: Vec<&Value> = windows.iter().filter(|w| same_window(&dialog["window"], &describe_window(w))).collect();
                if hits.len() != 1 {
                    log!("dialog window not tied, {} match", hits.len());
                    return None;
                }
                hits[0]["id"].as_i64()
            }
            Err(error) => {
                log!("dialog window lookup failed: {}", error.detail);
                None
            }
        }
    }

    /// Which actions an action waits for. In the user's windows those in the same window. A working tab holds a window for itself
    /// while an action runs, so there only those on the same tab.
    pub fn turn_of(&self, tab: i64, window: i64) -> (bool, i64) {
        if self.is_working(tab) { (true, tab) } else { (false, window) }
    }

    /// Runs an action once no other that can raise a dialog runs in the same Chrome window, so a dialog in a window has at
    /// most one action it can belong to, however many agents share the window. An action still waiting its turn when
    /// its call's time is up gives up its place and never runs.
    pub async fn with_window<T>(&self, turn: (bool, i64), run: impl Future<Output = Result<T, ToolError>>) -> Result<T, ToolError> {
        let lock = self.window_locks.borrow_mut().entry(turn).or_default().clone();
        let _turn = timeout(ms(ms_left()), lock.lock()).await.map_err(|_| ToolError::new("EXPIRED", "Another action in the same Chrome window ran the whole time, so this one was not started."))?;
        run.await
    }

    // ---------- the helper's events ----------

    pub async fn on_helper_event(&self, message: Value) {
        let data = message["data"].clone();
        let id = data["id"].as_i64().unwrap_or(0);
        let ds = &self.dialogs;
        match message["event"].as_str().unwrap_or("") {
            "dialog.gone" => {
                ds.seen.borrow_mut().retain(|d| d.id() != id);
                ds.unclaimed.borrow_mut().retain(|_, list| {
                    list.retain(|d| d.id() != id);
                    !list.is_empty()
                });
                return;
            }
            // A dialog the helper first saw as one kind and now sees as another (a box that became a Save As) is handled as
            // new, unless it was already answered or claimed
            "dialog.changed" => {
                let old = ds.seen.borrow().iter().find(|d| d.id() == id).cloned();
                if old.is_some_and(|d| *d.handled.borrow() != Handled::No || d.action.borrow().is_some()) {
                    return;
                }
                ds.seen.borrow_mut().retain(|d| d.id() != id);
            }
            "dialog.appeared" => {}
            _ => return,
        }
        let at = data["firstSeen"].as_i64().unwrap_or_else(now_ms);
        log!("dialog appeared {data}");
        if data["answering"] == true {
            return; // a request of ours is already answering it
        }
        let dialog = Rc::new(Dialog { data, at, handled: RefCell::new(Handled::No), window: Cell::new(None), action: RefCell::default(), unclaimed: Cell::new(false) });
        {
            let mut seen = ds.seen.borrow_mut();
            seen.push(dialog.clone());
            if seen.len() > 20 {
                seen.remove(0);
            }
        }
        if dialog.kind() == "credential" {
            return; // Windows Security and the like: only the user answers
        }
        // With no window to tie it to, it is left alone and listed by status
        let Some(window) = self.window_of_dialog(&dialog.data).await else { return };
        dialog.window.set(Some(window));
        self.claim(&dialog, window);
    }

    /// Gives a dialog to the one action or waiting call it can belong to
    fn claim(&self, dialog: &Rc<Dialog>, window: i64) {
        let ds = &self.dialogs;
        let waiters: Vec<Rc<Waiter>> = ds.waiters.borrow().iter().filter(|w| w.kind == dialog.kind() && w.armed.get().is_some_and(|(at, since)| at == window && dialog.at >= since)).cloned().collect();
        let mut live: Vec<Rc<Action>> = ds.expecting.borrow().iter().filter(|a| a.moved.get().unwrap_or(a.window) == window && a.until.get() > now_ms() && a.started <= dialog.at).cloned().collect();
        // Whichever of one agent's actions on one tab raised it, the dialog is that agent's for that tab, so the latest stands for
        // them all, and a call of that agent's that waits for the dialog stands for those before it
        if let Some(waiter) = waiters.first() {
            // So it does for any other finished action that asked for no file dialog
            live.retain(|a| (a.tab != waiter.tab || a.session != waiter.session) && (!a.settled.get() || a.started_download.get() || a.asked_for_file.get()));
        } else if live.iter().all(|a| a.tab == live[0].tab && a.session == live[0].session) {
            live = live.pop().into_iter().collect();
        }
        // Actions in one window run one at a time, so the one still running is the likeliest owner. One that finished a
        // moment ago only owns the dialog when nothing else could. That preference is for prompts only: a Save As still
        // needs exactly one action that could have raised it.
        let running: Vec<Rc<Action>> = live.iter().filter(|a| !a.settled.get()).cloned().collect();
        let owners = if dialog.kind() == "prompt" && !running.is_empty() { running } else { live };
        // An action that has gathered its result can no longer take a dialog, since its call is answering. It still counts,
        // so a later action cannot take what may be its dialog either.
        if waiters.len() + owners.len() != 1 || (waiters.is_empty() && owners[0].closed.get()) {
            let armed: Vec<_> = ds.waiters.borrow().iter().map(|w| (w.kind, w.armed.get())).collect();
            log!("dialog {} in window {window} first seen {} left alone: {} waiting calls and {} actions could own it, waits {armed:?}", dialog.id(), dialog.at, waiters.len(), owners.len());
            // A prompt or a late Save As or Open nobody can be sure of is named in the next result from this window, marked as
            // possibly another agent's. A file dialog is never answered on a guess.
            if ["prompt", "save", "open"].contains(&dialog.kind()) && waiters.is_empty() {
                dialog.unclaimed.set(true);
                let mut unclaimed = ds.unclaimed.borrow_mut();
                let list = unclaimed.entry(window).or_default();
                list.push(dialog.clone());
                if list.len() > 10 {
                    list.remove(0);
                }
            }
            return;
        }
        if let Some(waiter) = waiters.first() {
            *dialog.handled.borrow_mut() = Handled::Claimed;
            if let Some(found) = waiter.found.borrow_mut().take() {
                let _ = found.send(dialog.clone());
            }
            return;
        }
        *dialog.action.borrow_mut() = Some(owners[0].clone());
        owners[0].dialogs.borrow_mut().push(dialog.clone());
        // A Save As is answered only once the action itself shows it started a download. Until then it waits.
        if owners[0].settled.get() {
            self.maybe_save(dialog);
        }
    }

    // ---------- an automatic Save As ----------

    /// The action said a download started (Chrome created a download item while it ran), so a Save As in its window is its
    /// own, and it is answered into Downloads at once rather than left unseen. The server answers it within the time of
    /// the call that raised it, whichever call is running now, and that call waits for the answer.
    fn maybe_save(&self, dialog: &Rc<Dialog>) {
        let action = dialog.action.borrow().clone();
        let Some(action) = action.filter(|a| a.started_download.get()) else { return };
        if dialog.kind() != "save" || *dialog.handled.borrow() != Handled::No || !self.dialogs.seen.borrow().iter().any(|d| Rc::ptr_eq(d, dialog)) {
            return;
        }
        *dialog.handled.borrow_mut() = Handled::Pending;
        let (me, dialog) = (self.rc(), dialog.clone());
        let at = action.at.unwrap_or(i64::MAX).min(now_ms() + AUTO_SAVE_MS);
        spawn_local(async move {
            let params = json!({ "folder": sys::downloads_folder(), "existing": true, "window": dialog.owner(), "dialog": dialog.id() });
            let outcome = with_deadline(at, me.helper.request("file_dialog.save", params, 10_000, None)).await;
            let outcome = match outcome {
                Ok(answer) => confirm_saved(&answer).await,
                Err(error) if error.code == "EXPIRED" => Err(ToolError::new("EXPIRED", "The call's time ran out before it was answered.")),
                Err(error) => Err(error),
            };
            let handled = match outcome {
                Ok(file) => Handled::Saved(file),
                Err(error) => Handled::Failed(error.detail),
            };
            log!("answered a Save As an agent action raised: {}", if let Handled::Failed(why) = &handled { why.as_str() } else { "saved" });
            *dialog.handled.borrow_mut() = handled;
        });
    }

    // ---------- actions that may raise a dialog ----------

    /// Runs an action that may raise a Save As, an Open dialog or a prompt, with its window and start time on record, and
    /// gives its result with what became of them. A Save As in that window is answered only when the action's own effect
    /// shows Chrome started a download. A failed action is dropped at once, so it can never claim a dialog.
    pub async fn expect_dialogs(&self, session: &str, tab: i64, run: impl Future<Output = Answer>) -> Result<(Value, Value), ToolError> {
        let window = self.window_id_of(tab).await.ok();
        match window {
            Some(window) => self.with_window(self.turn_of(tab, window), self.expecting(session, tab, Some(window), run)).await,
            None => self.expecting(session, tab, None, run).await,
        }
    }

    async fn expecting(&self, session: &str, tab: i64, window: Option<i64>, run: impl Future<Output = Answer>) -> Result<(Value, Value), ToolError> {
        let ds = &self.dialogs;
        let action = Rc::new(Action {
            session: session.into(),
            tab,
            window: window.unwrap_or(-1),
            moved: Cell::new(None),
            at: deadline(),
            started: now_ms(),
            until: Cell::new(now_ms() + 60_000),
            dialogs: RefCell::default(),
            settled: Cell::new(false),
            started_download: Cell::new(false),
            asked_for_file: Cell::new(false),
            closed: Cell::new(false),
        });
        if window.is_some() {
            ds.expecting.borrow_mut().push(action.clone());
        }
        let done = |action: &Rc<Action>| ds.expecting.borrow_mut().retain(|a| !Rc::ptr_eq(a, action));
        // The latest first, for a tab its page opens
        {
            let mut acting = self.acting.borrow_mut();
            acting.retain(|(t, _)| *t != tab);
            acting.insert(0, (tab, session.into()));
            acting.truncate(500);
        }
        let result = {
            let _running = Counted::new(&self.actions);
            run.await
        };
        let result = result.inspect_err(|_| done(&action))?;
        let effect = &result["effect"];
        // Chrome names a download once it knows where it goes, so only one that waits with no name can have a Save As up
        let asks = |d: &Value| !render::truthy(&d["filename"]) && d["state"].as_str().is_none_or(|s| s == "in_progress");
        action.started_download.set(effect["chromeDownloads"].as_array().is_some_and(|d| d.iter().any(asks)));
        action.asked_for_file.set(render::truthy(&effect["filePicker"]));
        action.settled.set(true);
        // A Save As or a picker shows up a moment after the action that starts it returns
        action.until.set(now_ms() + 3000);
        if action.started_download.get() || action.asked_for_file.get() {
            sleep(ms(1500)).await;
        }
        for dialog in action.dialogs.borrow().iter() {
            self.maybe_save(dialog);
        }
        action.closed.set(true);
        let mut news = json!({});
        if let Some(window) = window {
            // Prompts in this window that no single earlier action could claim, and still open, are named here
            let mut left = ds.unclaimed.borrow_mut().remove(&window).unwrap_or_default();
            left.extend(action.moved.get().and_then(|moved| ds.unclaimed.borrow_mut().remove(&moved)).unwrap_or_default());
            let window = action.moved.get().unwrap_or(window);
            for dialog in left {
                let open = ds.seen.borrow().iter().any(|d| Rc::ptr_eq(d, &dialog));
                if open && !action.dialogs.borrow().iter().any(|d| Rc::ptr_eq(d, &dialog)) {
                    action.dialogs.borrow_mut().push(dialog);
                }
            }
            let dialogs = self.dialog_news(&action).await;
            if !dialogs.is_empty() {
                news["dialogs"] = json!(dialogs);
            }
            // Prompts the helper already reported as events for this action are not listed twice
            let known: Vec<String> = action.dialogs.borrow().iter().map(|d| d.key()).collect();
            let raised: Vec<Value> = self.prompts_raised(action.started, window).await.into_iter().filter(|p| !known.contains(&format!("{}|{}", render::line(&p["title"]), p["text"].as_str().unwrap_or("")))).collect();
            if !raised.is_empty() {
                news["prompts"] = json!(raised);
            }
            let me = self.rc();
            spawn_local(async move {
                sleep(ms(action.until.get() - now_ms())).await;
                me.dialogs.expecting.borrow_mut().retain(|a| !Rc::ptr_eq(a, &action));
            });
        } else {
            // Without the window, nothing could tie a dialog to this action, and the agent hears that
            news["dialogsWatched"] = json!(false);
        }
        Ok((result, news))
    }

    /// What happened to dialogs this action raised, so the agent hears about a Save As or an Open dialog it caused
    async fn dialog_news(&self, action: &Action) -> Vec<Value> {
        // An automatic Save As answer ends within this call's time, so the call waits for it
        let end = now_ms() + 2 * AUTO_SAVE_MS;
        while now_ms() < end && ms_left() > 250 && action.dialogs.borrow().iter().any(|d| *d.handled.borrow() == Handled::Pending) {
            sleep(ms(100)).await;
        }
        let dialogs = action.dialogs.borrow();
        dialogs
            .iter()
            .filter(|d| d.kind() != "prompt" || is_prompt(&d.data))
            .map(|d| {
                let mut shape = prompt_shape(&d.data);
                match &*d.handled.borrow() {
                    Handled::Saved(file) => {
                        shape["saved"] = file["path"].clone();
                        shape["bytes"] = file["bytes"].clone();
                    }
                    Handled::Failed(why) => shape["error"] = json!(why),
                    Handled::No => shape["waiting"] = json!(true),
                    Handled::Claimed | Handled::Pending => {}
                }
                if d.unclaimed.get() {
                    shape["possiblyAnotherAgents"] = json!(true);
                }
                shape
            })
            .collect()
    }

    /// Chrome's bubbles (such as "wants to download multiple files") send no event, so after an action the helper lists prompts
    /// once, and those that appeared in this window since the action started are reported with their whole text and
    /// buttons
    pub async fn prompts_raised(&self, started: i64, window: i64) -> Vec<Value> {
        if !self.helper.running() {
            return vec![];
        }
        let Ok(answer) = self.helper.request("prompts.list", json!({}), 3000, None).await else { return vec![] };
        let prompts: Vec<&Value> = answer["prompts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| !["save", "open", "folder", "credential"].contains(&p["kind"].as_str().unwrap_or("")) && is_prompt(p) && !p["window"].is_null())
            .filter(|p| p["firstSeen"].as_i64().filter(|at| *at > 0).is_none_or(|at| at >= started - 250))
            .collect();
        if prompts.is_empty() {
            return vec![];
        }
        let Ok(windows) = self.windows(5000).await else { return vec![] };
        let mine = windows.iter().find(|w| w["id"] == window).map(describe_window);
        let here = |p: &&Value| match self.dialogs.known_window(&p["window"]["id"]) {
            Some(known) => known == window,
            None => mine.as_ref().is_some_and(|mine| same_window(&p["window"], mine)),
        };
        prompts.into_iter().filter(here).map(prompt_shape).collect()
    }
}

/// A Save As answer is confirmed on disk. When Chrome is still writing the file (the helper says downloading), the file
/// appears once Chrome renames its .crdownload, so it is waited for, up to 90 s (inside the adapter's 150 s limit for a
/// download), before giving up.
pub async fn confirm_saved(answer: &Value) -> Answer {
    let path = answer["saved"].as_str().unwrap_or("");
    let downloading = answer["downloading"] == true;
    let end = now_ms() + if downloading { 90_000 } else { 0 };
    loop {
        match files::confirm_file(Path::new(path), None) {
            Ok(file) => return Ok(file),
            Err(error) if now_ms() >= end => {
                let why = if downloading { format!("Chrome was still writing {path} after 90 s.") } else { error.detail };
                return Err(ToolError::new("DOWNLOAD_FAILED", why).with(json!({ "reason": "not_on_disk" })));
            }
            Err(_) => sleep(ms(500)).await,
        }
    }
}
