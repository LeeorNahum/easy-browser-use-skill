//! The one server per user. Adapters (one per agent session) and native hosts (one per Chrome profile that runs the
//! extension) reach it over a pipe. It owns sessions and which agent opened which tab, talks to the extension and to
//! the desktop helper, launches Chrome when it is closed, and saves and confirms files. Listening on the pipe is the
//! lock: a second server that cannot listen exits at once.
//!
//! Everything runs on one thread, so state changes only at an await.
mod dialogs;
mod ext;
mod profiles;
mod stage;
mod tools;

use crate::{call, common::*, helper_client::Helper, install, ipc::*, log, render, sys, text, update};
use dialogs::Dialogs;
use ext::{Ext, Transfer};
use profiles::Profile;
use stage::{Popup, Stage};
use serde_json::{Map, Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, HashMap, HashSet},
    rc::{Rc, Weak},
};
use tokio::{
    sync::{Mutex, oneshot, watch},
    task::spawn_local,
    time::{sleep, timeout},
};

/// A failed call: a code the agent's text is chosen by, what happened, and data for that text
#[derive(Debug, Clone)]
pub struct ToolError {
    pub code: String,
    pub detail: String,
    pub data: Value,
}
impl ToolError {
    pub fn new(code: impl Into<String>, detail: impl Into<String>) -> ToolError {
        ToolError { code: code.into(), detail: detail.into(), data: Value::Null }
    }
    pub fn with(mut self, data: Value) -> ToolError {
        self.data = data;
        self
    }
    pub fn set(&mut self, key: &str, value: Value) {
        if !self.data.is_object() {
            self.data = json!({});
        }
        self.data[key] = value;
    }
}
pub type Answer = Result<Value, ToolError>;

/// Whether a dotted word is a request to the extension or the helper rather than a phrase
#[cfg(test)]
pub fn is_op(word: &str) -> bool {
    ["tabs.", "tab.", "stage.", "window.", "input.", "page.", "watch.", "download.", "upload.set", "upload.check", "file.", "file_dialog.", "login.prepare", "extension.reload", "extension.uninstall", "prompts.list", "prompts.press", "dialog.appeared", "dialog.changed", "dialog.gone"]
        .iter()
        .any(|op| word.starts_with(op))
        && word != "tabs.none"
        && word != "tabs.agent_window"
        && word != "file.saved"
        && word != "file.saved_size_unknown"
        && !["watch.ended", "watch.met", "watch.waiting"].contains(&word)
}

// ---------- state that survives a restart ----------

#[derive(Clone, Default)]
struct Owner {
    /// The Chrome profile it is in, by id
    profile: String,
    /// The agent's session, which is the one that opened it, or whose action did
    session: String,
    opened: i64,
    /// When a call last named the tab
    used: Option<i64>,
    /// The agent showed it to the user, so it stays open and is the user's for everyone else. An agent's other tabs are working
    /// tabs, which close by themselves. Either is known only from this record, never from the window the tab is in.
    shown: bool,
    /// Taken from the event of its opening, before the action that opened it named it
    by_event: bool,
}
/// Whose a tab is, for one agent
#[derive(Clone, Copy, PartialEq, Debug)]
enum Whose {
    /// Its own working tab
    Mine,
    /// One it opened and showed to the user
    Shown,
    /// The working tab of another agent that is still there
    Another,
    /// The working tab of an agent that is gone
    Left,
    Users,
}
impl Whose {
    fn word(self) -> &'static str {
        match self {
            Whose::Mine => "yours",
            Whose::Shown => "shown",
            Whose::Another => "agent",
            Whose::Left => "left",
            Whose::Users => "user",
        }
    }
}
#[derive(Clone)]
struct Watch {
    profile: String,
    session: String,
    tab: i64,
    fired: bool,
    /// When an agent last waited on it. A watch nobody comes back to keeps nothing open.
    waited: i64,
}
/// Which agent works in which tab, and the watches agents started
#[derive(Default)]
struct Book {
    /// The run of Chrome each profile's records are from, since tab ids start over with each
    runs: BTreeMap<String, String>,
    owners: BTreeMap<i64, Owner>,
    watches: BTreeMap<String, Watch>,
    /// Tabs that closed because nothing used them, and the address each showed, so an agent that comes back hears why
    unused: Vec<(i64, String)>,
}
/// Each profile numbers its downloads by itself
type DownloadKey = (String, i64);
#[derive(Clone, Default)]
struct Download {
    /// Which of all downloads heard of it is, since Chrome gives a number again after a restart
    nth: u64,
    told: Value,
}
struct Session {
    harness: Value,
    /// Its adapters. Commands an agent runs side by side share one session, also with the adapter its harness started.
    adapters: u32,
    /// The process that started its adapter and when that began, which for Claude Code is that agent's own
    started_by: Option<(u32, u64)>,
    /// Read back after a restart, so its adapter is reconnecting and its tabs are held
    restored: bool,
    last_seen: i64,
}
impl Book {
    fn read(from: &Value) -> Book {
        let objects = |v: &Value| v.as_object().cloned().unwrap_or_else(Map::new);
        Book {
            runs: objects(&from["runs"]).iter().filter_map(|(id, run)| Some((id.clone(), run.as_str()?.into()))).collect(),
            owners: objects(&from["owners"])
                .iter()
                .filter_map(|(tab, o)| {
                    Some((tab.parse().ok()?, Owner { profile: o["profile"].as_str().unwrap_or("").into(), session: o["session"].as_str()?.into(), opened: o["opened"].as_i64().unwrap_or(0), used: o["used"].as_i64(), shown: o["shown"] == true, by_event: false }))
                })
                .collect(),
            watches: objects(&from["watches"])
                .iter()
                .filter_map(|(id, w)| Some((id.clone(), Watch { profile: w["profile"].as_str().unwrap_or("").into(), session: w["session"].as_str()?.into(), tab: w["tab"].as_i64()?, fired: w["fired"] == true, waited: w["waited"].as_i64().unwrap_or_else(now_ms) })))
                .collect(),
            unused: vec![],
        }
    }
    fn write(&self) -> Value {
        let owners: Map<String, Value> = self
            .owners
            .iter()
            .map(|(tab, o)| {
                let mut v = json!({ "profile": o.profile, "session": o.session, "opened": o.opened });
                if let Some(used) = o.used {
                    v["used"] = json!(used);
                }
                if o.shown {
                    v["shown"] = json!(true);
                }
                (tab.to_string(), v)
            })
            .collect();
        let watches: Map<String, Value> = self.watches.iter().map(|(id, w)| (id.clone(), json!({ "profile": w.profile, "session": w.session, "tab": w.tab, "fired": w.fired, "waited": w.waited }))).collect();
        json!({ "runs": self.runs, "owners": owners, "watches": watches })
    }
}
/// The install's hold on the server: while it swaps the installed files or removes them, new tool calls are refused at
/// once with SERVER_PAUSED, and what already runs finishes. Only one install holds it at a time. When the running
/// work does not finish within the time the install gives, the server serves again and the install changes nothing.
/// An install whose link closes lets go too, so one that dies never leaves the server refusing calls.
struct Hold {
    link: u64,
    ready: bool,
    finishing: bool,
}

pub struct Server {
    me: Weak<Server>,
    token: String,
    started_at: i64,
    helper: Rc<Helper>,

    book: RefCell<Book>,
    sessions: RefCell<BTreeMap<String, Session>>,
    /// The profile agents work in when a call names none. One with no id yet is known by its run of Chrome.
    profile: RefCell<Option<Profile>>,
    /// Every profile whose extension ever connected, by its id
    known: RefCell<BTreeMap<String, Profile>>,

    /// The connected extensions, one per profile
    exts: RefCell<Vec<Rc<Ext>>>,
    exts_changed: watch::Sender<u64>,
    ensuring: RefCell<HashMap<String, Rc<tokio::sync::OnceCell<Result<(), ToolError>>>>>,
    /// The callers waiting for an answer from an extension, each with its connection
    asked: RefCell<HashMap<String, (u64, oneshot::Sender<Answer>)>>,
    /// Requests the extension may still act on, whether or not their caller still waits: the connection each went out on
    /// and its deadline. One leaves when the extension answers it, or, once that connection has closed, when its
    /// deadline and a moment more have passed, since the extension starts nothing for a request after its deadline.
    outstanding: RefCell<HashMap<String, (u64, i64)>>,
    next_request: Cell<u64>,
    /// So request ids never repeat across server restarts
    generation: String,
    /// An update stopped partway and is not seen finished yet: the extension has to come back on this program's build
    healing: Cell<bool>,
    /// After such an update, how many more times each profile's extension is asked to reload, by the profile's id
    reloads: RefCell<Option<HashMap<String, u32>>>,

    incoming: RefCell<HashMap<String, Rc<Transfer>>>,
    /// Files the page built during a click, by transfer: { saved, bytes } or { error }, and when
    auto_saved: RefCell<HashMap<String, (Value, i64)>>,
    /// Chrome download ids already given to a call
    claimed: RefCell<HashSet<DownloadKey>>,

    dialogs: Dialogs,
    /// Actions that can raise a dialog run one at a time in each of the user's windows and on each working tab
    window_locks: RefCell<HashMap<(bool, i64), Rc<Mutex<()>>>>,

    /// How many calls run on each tab
    calls_on: RefCell<HashMap<i64, u32>>,
    calls: Cell<u32>,
    /// A page-built download is only taken while an agent's action is running
    actions: Cell<u32>,
    chores: Cell<u32>,
    sweeping: Cell<bool>,
    /// The session that acts or acted last on each tab, the latest first
    acting: RefCell<Vec<(i64, String)>>,
    /// The call that did something on each tab last
    last_act: RefCell<HashMap<i64, Rc<Cell<bool>>>>,
    /// Tabs asked for and not seen yet: the word the extension names each by, its session, and whether it is for the user
    asked_open: RefCell<HashMap<String, (String, bool)>>,
    /// Tabs whose showing went wrong, so that it is not known yet whether they came before the user, each with when it was asked for
    unsettled: RefCell<HashMap<i64, i64>>,
    /// The pages drawn out of sight now, by tab, and the turns of the steps that put them there
    stages: RefCell<HashMap<i64, Rc<Stage>>>,
    stage_turns: RefCell<HashMap<i64, Rc<Mutex<()>>>>,
    /// How often each window was lit, by the helper's name for it
    lights: RefCell<HashMap<i64, u64>>,
    /// Chrome's downloads as it last told of them
    downloads: RefCell<HashMap<DownloadKey, Download>>,
    /// Popups agents' pages opened, by tab
    popups: RefCell<HashMap<i64, Popup>>,
    /// The windows the extension made for agents in this run of Chrome
    stage_windows: RefCell<HashSet<i64>>,
    /// One new window for agents at a time
    new_stage: Mutex<()>,
    adapters: Cell<u32>,
    last_activity: Cell<i64>,
    hold: RefCell<Option<Hold>>,
    listening: watch::Sender<bool>,
}

/// Counts something running, for as long as it is held
struct Counted<'a>(&'a Cell<u32>);
impl<'a> Counted<'a> {
    fn new(count: &'a Cell<u32>) -> Counted<'a> {
        count.set(count.get() + 1);
        Counted(count)
    }
}
impl Drop for Counted<'_> {
    fn drop(&mut self) {
        self.0.set(self.0.get() - 1);
    }
}

fn grace_ms() -> i64 {
    var_ms("EBU_GRACE_MS", 5 * 60_000).as_millis() as i64
}
/// A working tab that no call has used for this long closes by itself
fn tab_idle_ms() -> i64 {
    var_ms("EBU_TAB_IDLE_MS", 15 * 60_000).as_millis() as i64
}

pub async fn run() {
    let mut listener = match Listener::bind(&PIPE) {
        Ok(listener) => listener,
        Err(error) if in_use(&error) => return log!("another server is already listening, so this one exits"),
        Err(error) => return log!("could not listen on {}: {error}", *PIPE),
    };
    let server = Server::new();
    let state = json!({ "pid": std::process::id(), "pipe": *PIPE, "token": server.token, "version": *VERSION, "startedAt": iso(server.started_at) });
    if let Err(error) = write_json(&SERVER_JSON, &state) {
        return log!("could not write server.json: {error}");
    }
    log!("listening {} pid {} version {}", *PIPE, std::process::id(), *VERSION);
    if Helper::supported() {
        server.helper.start_soon();
    }
    if *IS_INSTALLED {
        if install::settle().await {
            server.healing.set(true);
            *server.reloads.borrow_mut() = Some(HashMap::new());
        }
        update::schedule(server.clone());
    }
    server.start_sweeps();
    let mut listening = server.listening.subscribe();
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok(stream) => {
                    let server = server.clone();
                    spawn_local(async move { server.client(stream).await });
                }
                Err(error) => { log!("accepting a connection failed: {error}"); sleep(ms(200)).await; }
            },
            _ = listening.wait_for(|on| !*on) => break,
        }
    }
    drop(listener);
    // The process ends in `shutdown`, once what is under way has been answered
    std::future::pending::<()>().await;
}

impl Server {
    fn new() -> Rc<Server> {
        let saved = read_json(&STATE.join("tabs.json")).unwrap_or(Value::Null);
        let sessions = saved["sessions"].as_object().into_iter().flatten().map(|(id, s)| (id.clone(), Session { harness: s["harness"].clone(), adapters: 0, started_by: None, restored: true, last_seen: now_ms() })).collect();
        Rc::new_cyclic(|me: &Weak<Server>| {
            let events = me.clone();
            Server {
                me: me.clone(),
                token: random_hex(32),
                started_at: now_ms(),
                helper: Helper::new(move |event| {
                    if let Some(server) = events.upgrade() {
                        spawn_local(async move { server.on_helper_event(event).await });
                    }
                }),
                book: RefCell::new(Book::read(&saved)),
                sessions: RefCell::new(sessions),
                profile: RefCell::new(Profile::read(&saved["profile"])),
                known: RefCell::new(saved["profiles"].as_array().into_iter().flatten().filter_map(Profile::read).map(|p| (p.id.clone(), p)).collect()),
                exts: RefCell::default(),
                exts_changed: watch::channel(0).0,
                ensuring: RefCell::default(),
                asked: RefCell::default(),
                outstanding: RefCell::default(),
                next_request: Cell::new(1),
                generation: random_hex(3),
                healing: Cell::new(false),
                reloads: RefCell::default(),
                incoming: RefCell::default(),
                auto_saved: RefCell::default(),
                claimed: RefCell::default(),
                dialogs: Dialogs::default(),
                window_locks: RefCell::default(),
                calls_on: RefCell::default(),
                calls: Cell::new(0),
                actions: Cell::new(0),
                chores: Cell::new(0),
                sweeping: Cell::new(false),
                acting: RefCell::default(),
                last_act: RefCell::default(),
                asked_open: RefCell::default(),
                unsettled: RefCell::default(),
                stages: RefCell::default(),
                stage_turns: RefCell::default(),
                popups: RefCell::new(
                    saved["popups"]
                        .as_object()
                        .into_iter()
                        .flatten()
                        .filter_map(|(tab, p)| Some((tab.parse().ok()?, Popup { profile: p["profile"].as_str()?.into(), opener: p["opener"].as_i64()?, used: p["used"].as_i64()?, closed: None })))
                        .collect(),
                ),
                stage_windows: RefCell::default(),
                lights: RefCell::default(),
                downloads: RefCell::default(),
                new_stage: Mutex::new(()),
                adapters: Cell::new(0),
                last_activity: Cell::new(now_ms()),
                hold: RefCell::default(),
                listening: watch::channel(true).0,
            }
        })
    }
    fn rc(&self) -> Rc<Server> {
        self.me.upgrade().expect("the server lives as long as its process")
    }

    /// Written at once, not batched, so a server killed right after a call keeps what that call changed
    fn save(&self) {
        let mut state = self.book.borrow().write();
        state["profile"] = self.profile.borrow().as_ref().map(Profile::write).unwrap_or(Value::Null);
        state["sessions"] = self.sessions.borrow().iter().map(|(id, s)| (id.clone(), json!({ "harness": s.harness, "lastSeen": s.last_seen }))).collect::<Map<_, _>>().into();
        state["popups"] = self.popups.borrow().iter().filter(|(_, p)| p.closed.is_none()).map(|(tab, p)| (tab.to_string(), json!({ "profile": p.profile, "opener": p.opener, "used": p.used }))).collect::<Map<_, _>>().into();
        state["profiles"] = self.known.borrow().values().map(Profile::write).collect();
        if let Err(error) = write_json(&STATE.join("tabs.json"), &state) {
            log!("could not save state: {error}");
        }
        self.tell_marks();
    }

    /// Each profile's extension keeps a copy of which tabs are agents', for a Chrome that starts again without this server
    fn tell_marks(&self) {
        let all: Vec<Rc<Ext>> = self.exts.borrow().clone();
        for ext in all {
            let profile = ext.profile.borrow().clone();
            let ids = |shown: bool| self.book.borrow().owners.iter().filter(|(_, o)| o.profile == profile.id && o.shown == shown).map(|(id, _)| *id).collect::<Vec<_>>();
            let marks = json!({ "working": ids(false), "shown": ids(true) });
            if *ext.told.borrow() == marks {
                continue;
            }
            *ext.told.borrow_mut() = marks.clone();
            let me = self.rc();
            self.within_now(profile, || {
                self.spawn_here(async move {
                    let _ = me.send("tabs.marks", marks, 5000).await;
                });
            });
        }
    }

    // ---------- sessions and tabs ----------

    /// A session restored after a server restart counts as present for 30 s, while its adapter reconnects. One whose
    /// adapter closed while this server ran is gone at once: that adapter died, and its agent comes back as a new session.
    fn present(&self, session: &str) -> bool {
        let reconnect = if *FAST { 1000 } else { 30_000 };
        self.sessions.borrow().get(session).is_some_and(|s| s.adapters > 0 || (s.restored && now_ms() - s.last_seen < reconnect))
    }

    /// Acting on a tab (not just reading it) that another agent opened and then left takes it over, so an agent whose
    /// harness restarted keeps its tabs. Its adapter is gone, so the tab is otherwise closed when the grace period ends.
    fn touch(&self, session: &str, tab: i64) {
        if self.whose(session, tab) == Whose::Left {
            self.book.borrow_mut().owners.get_mut(&tab).unwrap().session = session.into();
            self.save();
        }
    }

    fn is_working(&self, tab: i64) -> bool {
        self.book.borrow().owners.get(&tab).is_some_and(|o| !o.shown)
    }
    fn whose(&self, session: &str, tab: i64) -> Whose {
        let owner = self.book.borrow().owners.get(&tab).cloned();
        match owner {
            Some(o) if o.session == session => if o.shown { Whose::Shown } else { Whose::Mine },
            Some(o) if !o.shown => if self.present(&o.session) { Whose::Another } else { Whose::Left },
            _ => Whose::Users,
        }
    }

    /// Hands a working tab to the user, for good. false only takes back a mark for a tab that certainly never came before them.
    fn mark_shown(&self, tab: i64, shown: bool) {
        if let Some(owner) = self.book.borrow_mut().owners.get_mut(&tab) {
            owner.shown = shown;
        }
        self.save();
    }

    /// Registers a tab an agent asked for, as soon as Chrome has it
    fn opened(&self, session: &str, tab: i64, shown: bool) {
        let (new, profile) = (!self.book.borrow().owners.contains_key(&tab), self.profile_id());
        if new {
            self.book.borrow_mut().owners.insert(tab, Owner { profile, session: session.into(), opened: now_ms(), shown, ..Owner::default() });
            self.save();
        } else if shown && self.is_working(tab) {
            self.mark_shown(tab, true); // known first from the event of its opening
        }
    }

    /// Makes tabs that opened because of an agent's action that agent's own
    fn adopt(&self, session: &str, tabs: &Value) {
        self.adopt_as(session, tabs, false);
    }
    /// by_event is for a tab known only from the event of its opening. What the action itself names as its own corrects that.
    fn adopt_as(&self, session: &str, tabs: &Value, by_event: bool) {
        let (mut changed, profile) = (false, self.profile_id());
        for (id, outside) in tabs.as_array().into_iter().flatten().filter_map(|t| Some((t["id"].as_i64()?, t["outside"] == true))) {
            let mut book = self.book.borrow_mut();
            let known = book.owners.get(&id);
            // One shown to the user by then stays theirs, however late the action's own answer comes
            if known.is_none_or(|o| o.by_event && !by_event && !o.shown) {
                let opened = known.map_or_else(now_ms, |o| o.opened);
                book.owners.insert(id, Owner { profile: profile.clone(), session: session.into(), opened, by_event, ..Owner::default() });
                changed = true;
                drop(book);
                if outside {
                    self.move_in(id);
                }
            }
        }
        if changed {
            self.save();
        }
    }

    fn mark_used(&self, tab: i64) {
        if let Some(owner) = self.book.borrow_mut().owners.get_mut(&tab) {
            owner.used = Some(now_ms());
        } else {
            return;
        }
        self.save();
    }

    // ---------- tab housekeeping ----------

    fn start_sweeps(&self) {
        let every = |slow: i64| ms(if *FAST { 200 } else { slow });
        let me = self.rc();
        spawn_local(async move {
            loop {
                sleep(every(30_000)).await;
                let ended: Vec<String> = me.sessions.borrow().iter().filter(|(_, s)| s.adapters == 0 && now_ms() - s.last_seen > grace_ms()).map(|(id, _)| id.clone()).collect();
                for session in ended {
                    // Waits until the tabs can be closed
                    if me.exts.borrow().is_empty() && me.book.borrow().owners.values().any(|o| o.session == session && !o.shown) {
                        continue;
                    }
                    me.chore("closing the tabs of an ended session", me.close_tabs_of(&session)).await;
                }
            }
        });
        let me = self.rc();
        spawn_local(async move {
            loop {
                sleep(every(60_000)).await;
                let all: Vec<Rc<Ext>> = me.exts.borrow().clone();
                for ext in all {
                    let profile = ext.profile.borrow().clone();
                    me.within(profile, async {
                        me.chore("comparing watches with the extension", me.reconcile_watches()).await;
                        if *IS_INSTALLED {
                            me.heal(&ext).await;
                        }
                    })
                    .await;
                }
                me.chore("closing unused tabs", me.close_idle_tabs()).await;
                if *IS_INSTALLED {
                    install::tidy();
                }
                me.auto_saved.borrow_mut().retain(|_, (_, at)| now_ms() - *at < 600_000);
            }
        });
        let me = self.rc();
        spawn_local(async move {
            loop {
                sleep(ms(250)).await;
                me.tend_stages();
            }
        });
        // With no agent and no Chrome connected for a while, nothing needs the server, so it leaves
        let me = self.rc();
        let idle_exit = var_ms("EBU_IDLE_EXIT_MS", 10 * 60_000).as_millis() as i64;
        spawn_local(async move {
            loop {
                sleep(every(60_000)).await;
                let connected = me.adapters.get() > 0 || !me.exts.borrow().is_empty() || me.hold.borrow().is_some();
                if !connected && now_ms() - me.last_activity.get() > idle_exit {
                    log!("idle, exiting");
                    me.shutdown().await;
                }
            }
        });
    }

    /// Housekeeping works in Chrome as a call does: it does not start while an install holds the server, and the install
    /// waits for one already running as for a running call
    async fn chore(&self, what: &str, run: impl Future<Output = Result<(), ToolError>>) {
        if self.hold.borrow().is_some() {
            return;
        }
        let _running = Counted::new(&self.chores);
        if let Err(error) = run.await {
            log!("{what} failed: {} {}", error.code, error.detail);
        }
    }

    /// The profile and the run of Chrome a tab's record is from, while its extension is connected
    fn alive_in(&self, tab: i64) -> Option<(Profile, Option<String>)> {
        let id = self.book.borrow().owners.get(&tab)?.profile.clone();
        let ext = self.ext_of(&id)?;
        let profile = ext.profile.borrow().clone();
        Some((profile, self.book.borrow().runs.get(&id).cloned()))
    }

    /// Closes what an ended session still owns. Ownership and Chrome's run are checked again right before each close,
    /// since an agent may take a tab over, or Chrome may restart and reuse the id, while earlier closes run.
    async fn close_tabs_of(&self, session: &str) -> Result<(), ToolError> {
        let mine = |o: &Owner| o.session == session && !o.shown;
        let connected = || self.sessions.borrow().get(session).is_some_and(|s| s.adapters > 0);
        let tabs: Vec<i64> = self.book.borrow().owners.iter().filter(|(_, o)| mine(o)).map(|(id, _)| *id).collect();
        let mut closed = Vec::new();
        for id in tabs {
            let Some((profile, _)) = self.alive_in(id) else { continue };
            // One another agent reads or watches waits until that ends
            let watched = self.book.borrow().watches.values().any(|w| w.tab == id && !w.fired && w.session != session && self.present(&w.session) && now_ms() - w.waited < tab_idle_ms());
            if !self.book.borrow().owners.get(&id).is_some_and(mine) || connected() || watched || self.calls_on.borrow().contains_key(&id) {
                continue;
            }
            match self.within(profile, self.close_for_sure(id)).await {
                Ok(_) => closed.push(id),
                Err(error) if error.code == "TAB_NOT_FOUND" => {}
                Err(error) => {
                    log!("could not close a left tab {id}: {}", error.detail);
                    continue;
                }
            }
            let still = self.book.borrow().owners.get(&id).is_some_and(|o| o.session == session);
            if still {
                self.book.borrow_mut().owners.remove(&id);
            }
        }
        if !connected() && !self.book.borrow().owners.values().any(mine) {
            let watches: Vec<(String, String)> = self.book.borrow().watches.iter().filter(|(_, w)| w.session == session).map(|(id, w)| (id.clone(), w.profile.clone())).collect();
            for (watch, profile) in watches {
                self.book.borrow_mut().watches.remove(&watch);
                self.stop_watch(watch, &profile);
            }
            self.sessions.borrow_mut().remove(session);
            // What it showed is the user's from now on
            self.book.borrow_mut().owners.retain(|_, o| o.session != session);
        }
        self.save();
        if !closed.is_empty() {
            log!("closed the tabs of an ended session {session} {closed:?}");
        }
        Ok(())
    }

    /// Closes an agent's tab that nobody is there to answer for. A page can ask before it is left, and Chrome would wait for that answer
    /// for good.
    async fn close_for_sure(&self, tab: i64) -> Answer {
        self.send("tabs.close", json!({ "id": tab, "sure": true }), 12_000).await
    }

    /// Whether nothing has used a working tab for the limit. A wait_for is a call like any other, so a watch keeps its tab for as
    /// long after its last one.
    fn unused(&self, tab: i64) -> bool {
        let owner = self.book.borrow().owners.get(&tab).cloned();
        owner.is_some_and(|o| !o.shown && !self.calls_on.borrow().contains_key(&tab) && now_ms() - o.used.unwrap_or(o.opened) >= tab_idle_ms())
    }

    /// A tab an agent opened, or a page its action opened, that nothing has used for the limit closes by itself, so an agent
    /// that forgets its tabs in a session that lasts for days does not leave them open, on a chat for instance. An agent that
    /// names the tab later hears that, and its address.
    async fn close_idle_tabs(&self) -> Result<(), ToolError> {
        if self.sweeping.replace(true) {
            return Ok(());
        }
        let tabs: Vec<i64> = self.book.borrow().owners.keys().copied().collect();
        let mut closed = Vec::new();
        for id in tabs {
            if !self.unused(id) {
                continue;
            }
            let Some((profile, run)) = self.alive_in(id) else { continue };
            let url = self.within(profile.clone(), self.tab_info(id)).await.and_then(|t| t["url"].as_str().map(String::from)).unwrap_or_default();
            if !self.unused(id) || self.alive_in(id) != Some((profile.clone(), run)) {
                continue; // a call came meanwhile, or Chrome restarted and may use the id again
            }
            match self.within(profile, self.close_for_sure(id)).await {
                Err(error) if error.code != "TAB_NOT_FOUND" => {
                    log!("could not close an unused tab {id}: {}", error.detail);
                    continue;
                }
                _ => {}
            }
            self.book.borrow_mut().owners.remove(&id);
            self.save();
            let mut book = self.book.borrow_mut();
            book.unused.push((id, url));
            if book.unused.len() > 200 {
                book.unused.remove(0);
            }
            closed.push(id);
        }
        self.sweeping.set(false);
        if !closed.is_empty() {
            log!("closed agent tabs no call used for a while {closed:?}");
        }
        Ok(())
    }

    // ---------- one call ----------

    fn error_reply(&self, id: &Value, error: &ToolError) -> Value {
        json!({
            "type": "result", "id": id, "ok": false, "data": error.data,
            "error": { "code": error.code, "detail": error.detail, "text": render::error_text(&error.code, &error.detail, &error.data) },
        })
    }

    async fn call(&self, session: &str, message: &Value) -> Value {
        let id = &message["id"];
        let tool = message["tool"].as_str().unwrap_or("");
        if self.hold.borrow().is_some() {
            log!("call {session} {tool} refused during maintenance");
            return self.error_reply(id, &ToolError::new("SERVER_PAUSED", ""));
        }
        let started = now_ms();
        let _running = Counted::new(&self.calls);
        // One left out can come as null, and a tab by its number alone
        let mut args = if message["args"].is_object() { message["args"].clone() } else { json!({}) };
        args.as_object_mut().unwrap().retain(|_, value| !value.is_null());
        if args["tab"].is_number() {
            args["tab"] = json!(format!("t{}", args["tab"]));
        }
        let result = match message["deadline"].as_i64() {
            None => Err(ToolError::new("INVALID_ARGUMENT", "The call came without a deadline.")),
            Some(at) => with_deadline(at - RESERVE_MS, self.run_tool(session, tool, &args)).await,
        };
        let took = now_ms() - started;
        match result {
            Ok(mut data) => {
                let how = data["how"].as_str().map(|h| format!(" how {h}")).unwrap_or_default();
                log!("call {session} {tool} ok {took} ms{how}");
                let mut content = vec![json!({ "type": "text", "text": render::result(tool, &data) })];
                if let Some(image) = data.as_object_mut().and_then(|d| d.remove("image")).filter(Value::is_string) {
                    content.push(json!({ "type": "image", "data": image, "mimeType": "image/png" }));
                }
                json!({ "type": "result", "id": id, "ok": true, "content": content, "data": data })
            }
            Err(mut error) => {
                // Only the agent hears the address, since one can carry a sign-in code
                let gone = tools::tab_id(&args["tab"]).ok().filter(|_| error.code == "TAB_NOT_FOUND");
                let address = gone.and_then(|tab| self.book.borrow().unused.iter().rev().find(|(id, _)| *id == tab).map(|(_, url)| url.clone()));
                // What an agent typed can be a password, so it reaches neither the log nor an error
                let quiet = unsaid(&error.detail, &args);
                log!("call {session} {tool} {} {took} ms {}", error.code, without_addresses(&quiet).chars().take(600).collect::<String>());
                error.detail = quiet;
                if !error.data.is_null() {
                    error.data = serde_json::from_str(&unsaid(&error.data.to_string(), &args)).unwrap_or(Value::Null);
                }
                if let Some(address) = address {
                    error.set("unused", json!(address));
                }
                self.error_reply(id, &error)
            }
        }
    }

    async fn run_tool(&self, session: &str, tool: &str, args: &Value) -> Answer {
        let Some(spec) = text::tool(tool) else {
            let tools: Vec<&str> = text::tools().iter().filter_map(|t| t["name"].as_str()).collect();
            let call = format!("\"{}\" call", server_program().display());
            return Err(ToolError::new("UNKNOWN_TOOL", text::phrase(if self.shell_is_same(session) { "error.unknown_tool" } else { "error.unknown_tool_apart" }, &[("tool", tool), ("tools", &tools.join(", ")), ("call", &call)])));
        };
        if let Some(problem) = call::problem(tool, args) {
            return Err(ToolError::new("INVALID_ARGUMENT", problem));
        }
        for key in text::required(spec) {
            if args[key].is_null() || args[key] == "" {
                return Err(ToolError::new("INVALID_ARGUMENT", format!("{tool} needs {key}.")));
            }
        }
        if args["ref"] == "" {
            return Err(ToolError::new("INVALID_ARGUMENT", "ref is empty. Take one from read_page or find."));
        }
        // The tab this call names, directly or through the watch it continues, counts as used while the call runs, reads
        // included
        let named = match args["watch"].as_str() {
            Some(watch) if tool == "wait_for" => self.book.borrow().watches.get(watch).map(|w| w.tab),
            _ => tools::tab_id(&args["tab"]).ok(),
        };
        let _use = named.map(|tab| InUse::new(self, tab));
        // The profile is settled for the whole call, so choosing another meanwhile leaves this call where it is
        let known = |p: &Profile| !p.id.is_empty() || p.folder.is_some();
        let place = self.place_of(tool, args).await?.or_else(|| self.profile.borrow().clone().filter(known));
        let run = Box::pin(tools::counting_acts(self.tool(session, tool, args)));
        match place {
            Some(profile) => self.within(profile, run).await,
            None => run.await,
        }
    }

    // ---------- the pipe ----------

    async fn client(self: Rc<Self>, stream: impl Stream + 'static) {
        let (conn, mut lines) = Conn::start(stream);
        let Ok(Some(hello)) = timeout(ms(5000), lines.next()).await else { return conn.end() };
        self.last_activity.set(now_ms());
        if hello["type"] != "hello" || hello["token"] != self.token.as_str() {
            return conn.end();
        }
        match hello["role"].as_str().unwrap_or("") {
            "adapter" => self.adapter(&conn, &mut lines, &hello).await,
            "host" => {
                conn.send(&json!({ "type": "welcome", "server": *VERSION }));
                conn.chrome.set(hello["chrome"].as_u64().unwrap_or(0) as u32);
                log!("native host connected");
                while let Some(message) = lines.next().await {
                    self.last_activity.set(now_ms());
                    self.on_extension_message(&conn, message);
                }
                self.extension_gone(&conn);
            }
            "control" => {
                conn.send(&json!({ "type": "welcome", "server": *VERSION, "app": if *IS_INSTALLED { APP.clone() } else { ME.clone() }, "pid": std::process::id() }));
                while let Some(message) = lines.next().await {
                    if message["type"] == "control" {
                        let (me, conn) = (self.clone(), conn.clone());
                        spawn_local(async move { me.control(&conn, message).await });
                    }
                }
                let mut hold = self.hold.borrow_mut();
                if hold.as_ref().is_some_and(|h| h.link == conn.id && !h.finishing) {
                    *hold = None;
                    log!("the install closed its link, serving again");
                }
            }
            _ => {}
        }
        self.last_activity.set(now_ms());
        conn.end();
    }

    /// The session of an adapter that does not say which agent it is, as those from before an update do not, by the Claude Code process
    /// that started it. Only when it is the one session of that process, so never beside a name that is known.
    fn unnamed_session_of(&self, process: (u32, u64)) -> Option<String> {
        let sessions = self.sessions.borrow();
        let mut its = sessions.iter().filter(|(_, s)| s.adapters > 0 && s.started_by == Some(process));
        let (id, s) = its.next().filter(|_| its.next().is_none())?;
        (id.starts_with("s-") && s.harness.as_str().is_some_and(|h| h.starts_with("claude"))).then(|| id.clone())
    }
    /// Whether a command from this agent's shell comes to the same session
    fn shell_is_same(&self, session: &str) -> bool {
        let by = self.sessions.borrow().get(session).and_then(|s| s.started_by);
        session.starts_with("c-") || by.is_some_and(|by| self.unnamed_session_of(by).is_some())
    }

    async fn adapter(self: &Rc<Self>, conn: &Rc<Conn>, lines: &mut Lines, hello: &Value) {
        let client = &hello["client"];
        // With when it began, since Windows gives the number of a process that ended to a later one
        let process = |pid: u32| Some((pid, sys::began(pid))).filter(|(_, began)| *began != 0);
        let started_by = if client["harness"] == "command line" { None } else { client["pid"].as_u64().and_then(|pid| process(sys::started_by(pid as u32, "server.log")?)) };
        let unnamed = client["claude"].as_u64().and_then(|pid| self.unnamed_session_of(process(pid as u32)?));
        let session = unnamed.unwrap_or_else(|| hello["session"].as_str().unwrap_or("").to_string());
        let (harness, adapters, started_by) = match (self.sessions.borrow().get(&session), &client["harness"]) {
            // A command leaves what is known of the agent's adapter
            (Some(s), harness) if harness.is_null() || harness == "command line" => (s.harness.clone(), s.adapters, s.started_by),
            (s, harness) => (harness.clone(), s.map_or(0, |s| s.adapters), started_by),
        };
        self.sessions.borrow_mut().insert(session.clone(), Session { harness, adapters: adapters + 1, started_by, restored: false, last_seen: now_ms() });
        self.adapters.set(self.adapters.get() + 1);
        self.save();
        conn.send(&json!({ "type": "welcome", "server": *VERSION, "session": session }));
        log!("adapter connected {session} {}", hello["client"]);
        while let Some(message) = lines.next().await {
            self.last_activity.set(now_ms());
            if message["type"] == "call" {
                let (me, conn, session) = (self.clone(), conn.clone(), session.clone());
                spawn_local(async move {
                    let id = message["id"].clone();
                    let server = me.clone();
                    // A fault in one call is answered as one, and the server goes on
                    let reply = spawn_local(async move { server.call(&session, &message).await }).await;
                    conn.send(&reply.unwrap_or_else(|_| me.error_reply(&id, &ToolError::new("INTERNAL", "The server stopped working on this call partway, so what it did is unknown."))));
                });
            }
        }
        self.adapters.set(self.adapters.get() - 1);
        if let Some(s) = self.sessions.borrow_mut().get_mut(&session) {
            (s.adapters, s.restored, s.last_seen) = (s.adapters - 1, false, now_ms());
        }
        self.save();
        log!("adapter disconnected {session}");
    }

    // ---------- the install's requests ----------

    /// Whether nothing is under way: no tool call, no tab housekeeping, no extension request that may still act, no file
    /// arriving from the extension, no Save As being answered
    pub fn is_idle(&self) -> bool {
        self.calls.get() == 0 && self.actions.get() == 0 && self.chores.get() == 0 && !self.extension_busy() && self.incoming.borrow().is_empty() && !self.dialogs.answering()
    }

    async fn until(&self, limit: i64, check: impl Fn() -> bool) -> bool {
        let end = now_ms() + limit;
        while !check() && now_ms() < end {
            sleep(ms(100)).await;
        }
        check()
    }

    async fn control(&self, conn: &Rc<Conn>, message: Value) {
        let answer = |mut fields: Value| {
            fields["type"] = json!("control-result");
            fields["id"] = message["id"].clone();
            if fields["ok"].is_null() {
                fields["ok"] = json!(true);
            }
            conn.send(&fields);
        };
        let holds = |ready: bool| self.hold.borrow().as_ref().is_some_and(|h| h.link == conn.id && (!ready || h.ready));
        match message["op"].as_str().unwrap_or("") {
            "status" => {
                let ext = self.ext();
                let extension = json!({ "connected": ext.is_some(), "build": ext.map(|e| e.hello.borrow()["build"].clone()) });
                answer(json!({ "extension": extension, "profile": self.in_use().map(|p| p.label()), "others": self.other_profiles() }));
            }
            "profile" => match self.choose_named(message["name"].as_str().unwrap_or("")) {
                Ok(name) => answer(json!({ "name": name })),
                Err(error) => answer(json!({ "ok": false, "error": error })),
            },
            "maintenance" => {
                if self.hold.borrow().is_some() {
                    return answer(json!({ "ok": false, "error": "Another install or uninstall is under way.", "busy": true, "waitFor": "setup" }));
                }
                *self.hold.borrow_mut() = Some(Hold { link: conn.id, ready: false, finishing: false });
                log!("pausing new calls for an install");
                self.until(message["waitMs"].as_i64().unwrap_or(0).clamp(0, 600_000), || self.is_idle() || !holds(false)).await;
                if !holds(false) {
                    return; // the install let go while the work ran
                }
                if !self.is_idle() {
                    *self.hold.borrow_mut() = None;
                    log!("browser work did not finish in time, so the server serves again");
                    return answer(json!({ "ok": false, "error": "Browser calls were still running.", "busy": true, "waitFor": "calls" }));
                }
                self.hold.borrow_mut().as_mut().unwrap().ready = true;
                answer(json!({}));
            }
            "resume" => {
                if self.hold.borrow().as_ref().is_some_and(|h| h.link == conn.id && !h.finishing) {
                    *self.hold.borrow_mut() = None;
                    log!("the install let go, serving again");
                }
                answer(json!({}));
            }
            // For a copy that takes over and knows nothing of the agents' windows
            "close-agents-tabs" => {
                if !holds(true) {
                    return answer(json!({ "ok": false, "error": "close-agents-tabs needs maintenance first" }));
                }
                answer(json!({ "left": self.close_agents_tabs(false).await }));
            }
            op @ ("restart" | "uninstall") => {
                if !holds(true) {
                    return answer(json!({ "ok": false, "error": format!("{op} needs maintenance first") }));
                }
                self.hold.borrow_mut().as_mut().unwrap().finishing = true;
                let (extension, left) = if op == "restart" { (self.restart().await, vec![]) } else { self.uninstall().await };
                answer(json!({ "extension": extension, "left": left }));
                sleep(ms(200)).await;
                self.shutdown().await;
            }
            op => answer(json!({ "ok": false, "error": format!("unknown op {op}") })),
        }
    }

    /// The extensions in profiles other than the chosen one
    fn others(&self) -> Vec<Rc<Ext>> {
        let chosen = self.ext().map(|e| e.conn.id);
        self.exts.borrow().iter().filter(|e| Some(e.conn.id) != chosen).cloned().collect()
    }

    async fn restart(&self) -> &'static str {
        log!("restarting for an install");
        // The server the reloaded extension starts takes the pipe once this one stops listening
        let _ = self.listening.send(false);
        for other in self.others() {
            other.conn.send(&json!({ "type": "request", "id": "reload", "op": "extension.reload", "params": {}, "deadline": now_ms() + 5000 }));
        }
        if self.ext().is_none() {
            return "not_connected";
        }
        match self.send("extension.reload", json!({}), 5000).await {
            Ok(_) => "reloaded",
            Err(error) => {
                log!("the extension did not reload: {}", error.detail);
                "failed"
            }
        }
    }

    /// Closes the tabs agents work in, in every profile: all of them, or those in windows nobody can see. Without the extension
    /// those windows would stay out of sight for good. Gives those that stayed, by title and address.
    async fn close_agents_tabs(&self, all: bool) -> Vec<String> {
        let mut left = Vec::new();
        for ext in self.exts.borrow().clone() {
            let profile = ext.profile.borrow().clone();
            left.extend(self.within(profile.clone(), self.close_agents_tabs_here(&profile.id, all)).await);
        }
        left
    }
    async fn close_agents_tabs_here(&self, profile: &str, all: bool) -> Vec<String> {
        let list = async || self.send("tabs.list", json!({}), 5000).await.map(|a| a["windows"].as_array().cloned().unwrap_or_default());
        let tabs_in = |w: &Value| w["tabs"].as_array().cloned().unwrap_or_default();
        let hidden = |w: &Value| w["stage"] == true || w["type"] == "popup";
        let owned = |tab: &Value| tab["id"].as_i64().is_some_and(|id| self.is_working(id));
        let unseen: Vec<i64> = list().await.unwrap_or_default().iter().filter(|w| hidden(w)).flat_map(tabs_in).filter_map(|t| t["id"].as_i64()).collect();
        let tabs: Vec<i64> = self.book.borrow().owners.iter().filter(|(tab, o)| o.profile == profile && !o.shown && (all || unseen.contains(tab))).map(|(tab, _)| *tab).collect();
        // Side by side, since a page can take seconds
        let closing: Vec<_> = tabs
            .into_iter()
            .map(|tab| {
                let (me, here) = (self.rc(), self.here().unwrap_or_default());
                spawn_local(async move {
                    let run = async {
                        me.clear_stage(tab).await;
                        match me.close_for_sure(tab).await {
                            Err(error) if error.code != "TAB_NOT_FOUND" => log!("an agent's tab {tab} stayed open: {} {}", error.code, error.detail),
                            _ => drop(me.book.borrow_mut().owners.remove(&tab)),
                        }
                    };
                    me.within(here, run).await;
                })
            })
            .collect();
        for one in closing {
            let _ = one.await;
        }
        self.save();
        // The extension closes its own windows once they are empty
        let mut stays = Vec::new();
        for _ in 0..15 {
            let Ok(windows) = list().await else { break };
            let still = |w: &&Value| w["stage"] == true || tabs_in(w).iter().any(owned);
            stays = windows.iter().filter(still).flat_map(|w| tabs_in(w).into_iter().filter(|t| w["stage"] == true || (owned(t) && (all || hidden(w)))).collect::<Vec<_>>()).collect();
            if !windows.iter().any(|w| w["stage"] == true) {
                break;
            }
            sleep(ms(200)).await;
        }
        stays.iter().map(|t| format!("\"{}\" {}", t["title"].as_str().unwrap_or(""), t["url"].as_str().unwrap_or(""))).collect()
    }

    /// The extension answers before it removes itself, so removal shows only as its connection closing and not coming back.
    /// The server keeps listening meanwhile, so an extension that is still there reconnects here.
    async fn uninstall(&self) -> (&'static str, Vec<String>) {
        log!("stopping for an uninstall");
        let left = self.close_agents_tabs(true).await;
        for other in self.others() {
            other.conn.send(&json!({ "type": "request", "id": "uninstall", "op": "extension.uninstall", "params": {}, "deadline": now_ms() + 5000 }));
        }
        let outcome = if self.ext().is_none() {
            "not_connected"
        } else if let Err(error) = self.send("extension.uninstall", json!({}), 5000).await {
            log!("the extension did not remove itself: {}", error.detail);
            "failed"
        } else if !self.until(5000, || self.ext().is_none()).await {
            "stayed"
        } else if self.until(3000, || self.ext().is_some()).await {
            "reconnected"
        } else {
            "gone"
        };
        let _ = self.listening.send(false);
        (outcome, left)
    }

    async fn shutdown(&self) {
        let _ = self.listening.send(false);
        self.helper.stop().await;
        if read_json(&SERVER_JSON).is_some_and(|s| s["pid"] == std::process::id()) {
            let _ = std::fs::remove_file(&*SERVER_JSON);
        }
        std::process::exit(0);
    }
}

/// Marks a tab used when a call on it starts and when it ends, and in use between
struct InUse<'a>(&'a Server, i64);
impl<'a> InUse<'a> {
    fn new(server: &'a Server, tab: i64) -> InUse<'a> {
        *server.calls_on.borrow_mut().entry(tab).or_insert(0) += 1;
        server.mark_used(tab);
        InUse(server, tab)
    }
}
impl Drop for InUse<'_> {
    fn drop(&mut self) {
        let mut calls = self.0.calls_on.borrow_mut();
        let left = calls.get(&self.1).copied().unwrap_or(1) - 1;
        if left > 0 {
            calls.insert(self.1, left);
        } else {
            calls.remove(&self.1);
        }
        drop(calls);
        self.0.mark_used(self.1);
    }
}

/// For the log, which keeps the site and not the address, since one can carry a sign-in code
fn without_addresses(text: &str) -> String {
    static URL: std::sync::LazyLock<regex_lite::Regex> = std::sync::LazyLock::new(|| regex_lite::Regex::new(r#"(?i)(https?://[^/\s?#"')]+)[/?#][^\s"')]*"#).unwrap());
    URL.replace_all(text, "$1/...").into_owned()
}
/// A message without the words a call was given to type into a page
fn unsaid(text: &str, args: &Value) -> String {
    let typed = if args["watch"].is_null() && args["ref_gone"].is_null() { &args["text"] } else { &Value::Null };
    let values = args["fields"].as_array().into_iter().flatten().map(|f| &f["value"]).chain([typed]);
    values.filter_map(Value::as_str).filter(|v| !v.trim().is_empty()).fold(text.to_string(), |text, value| {
        // The way it stands in JSON too, where a quote or a backslash in it is written differently
        let inner = json!(value).to_string();
        let hide = |text: String, value: &str| if value.chars().count() > 2 { text.replace(value, "(hidden)") } else { hide_word(&text, value) };
        hide(hide(text, value), &inner[1..inner.len() - 1])
    })
}
/// One or two typed characters are in many words, so they are taken out only where they stand alone
fn hide_word(text: &str, short: &str) -> String {
    let joins = |a: Option<char>, b: Option<char>| a.is_some_and(char::is_alphanumeric) && b.is_some_and(char::is_alphanumeric);
    let (mut out, mut from) = (String::new(), 0);
    for (at, _) in text.match_indices(short) {
        let end = at + short.len();
        if joins(text[..at].chars().next_back(), short.chars().next()) || joins(text[end..].chars().next(), short.chars().next_back()) {
            continue;
        }
        out.push_str(&text[from..at]);
        out.push_str("(hidden)");
        from = end;
    }
    out + &text[from..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typed_words_stay_out_of_messages() {
        let args = |v: &str| json!({ "fields": [{ "ref": "e1", "value": v }] });
        assert_eq!(unsaid("The page said: 'ab is too short', about", &args("ab")), "The page said: '(hidden) is too short', about");
        assert_eq!(unsaid("7 of 17 fields", &args("7")), "(hidden) of 17 fields");
        assert_eq!(unsaid("wrong: hunter2", &args("hunter2")), "wrong: (hidden)");
        assert_eq!(unsaid("nothing here", &args(" ")), "nothing here");
        assert_eq!(without_addresses("t1 is on its way to https://a.example/cb?code=1 (waited 10 s), from https://b.example."), "t1 is on its way to https://a.example/... (waited 10 s), from https://b.example.");
    }
}
