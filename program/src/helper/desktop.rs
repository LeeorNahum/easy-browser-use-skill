//! The helper's frame: windows and their processes, the watcher that reports Chrome's dialogs, the one deadline and the
//! desktop lock of each request, and the requests themselves.
use super::{files, input, login, prompts, stage, uia};
use crate::common::*;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    io::{BufRead, Write},
    sync::{
        LazyLock, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicI64, Ordering::SeqCst},
        mpsc::{Receiver, RecvTimeoutError, channel},
    },
    time::{Duration, Instant},
};
use windows::{
    Win32::{
        Foundation::*,
        System::Threading::*,
        UI::{HiDpi::*, WindowsAndMessaging::*},
    },
    core::{BOOL, PCWSTR},
};

/// A request that did not work: a code, what happened, and data for the server
#[derive(Debug, Clone)]
pub struct Failure {
    pub code: String,
    pub message: String,
    pub data: Value,
}
pub type Outcome<T = Value> = Result<T, Failure>;
pub fn fail(code: &str, message: impl Into<String>) -> Failure {
    Failure { code: code.into(), message: message.into(), data: Value::Null }
}
impl Failure {
    pub fn with(mut self, key: &str, value: impl Into<Value>) -> Failure {
        if !self.data.is_object() {
            self.data = json!({});
        }
        self.data[key] = value.into();
        self
    }
}

pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|broken| broken.into_inner())
}
pub fn pause(ms: i64) {
    std::thread::sleep(Duration::from_millis(ms.max(0) as u64));
}

// ---------- windows ----------

/// A window by its handle, as a number that can cross threads
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug, Default)]
pub struct Win(pub isize);

pub const BROWSER_CLASS: &str = "Chrome_WidgetWin_1";
pub const DIALOG_CLASS: &str = "#32770";

impl Win {
    pub fn h(self) -> HWND {
        HWND(self.0 as *mut _)
    }
    pub fn is_none(self) -> bool {
        self.0 == 0
    }
    pub fn exists(self) -> bool {
        unsafe { IsWindow(Some(self.h())).as_bool() }
    }
    pub fn visible(self) -> bool {
        unsafe { IsWindowVisible(self.h()).as_bool() }
    }
    pub fn minimized(self) -> bool {
        unsafe { IsIconic(self.h()).as_bool() }
    }
    pub fn hung(self) -> bool {
        unsafe { IsHungAppWindow(self.h()).as_bool() }
    }
    pub fn text(self) -> String {
        let mut buffer = [0u16; 512];
        let length = unsafe { GetWindowTextW(self.h(), &mut buffer) };
        String::from_utf16_lossy(&buffer[..length as usize])
    }
    pub fn class(self) -> String {
        let mut buffer = [0u16; 128];
        let length = unsafe { GetClassNameW(self.h(), &mut buffer) };
        String::from_utf16_lossy(&buffer[..length as usize])
    }
    pub fn pid(self) -> u32 {
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(self.h(), Some(&mut pid)) };
        pid
    }
    pub fn thread(self) -> u32 {
        unsafe { GetWindowThreadProcessId(self.h(), None) }
    }
    /// Its left, top, width and height in pixels
    pub fn rect(self) -> [i32; 4] {
        let mut r = RECT::default();
        let _ = unsafe { GetWindowRect(self.h(), &mut r) };
        [r.left, r.top, r.right - r.left, r.bottom - r.top]
    }
    pub fn owner(self) -> Win {
        unsafe { GetWindow(self.h(), GW_OWNER) }.map_or(Win(0), Win::from)
    }
    /// The window at the end of its chain of owners
    pub fn root(self) -> Win {
        let root = Win::from(unsafe { GetAncestor(self.h(), GA_ROOTOWNER) });
        if root.is_none() { self } else { root }
    }
    pub fn control(self, id: i32) -> Option<Win> {
        unsafe { GetDlgItem(Some(self.h()), id) }.ok().map(Win::from).filter(|w| !w.is_none())
    }
    pub fn control_id(self) -> i32 {
        unsafe { GetDlgCtrlID(self.h()) }
    }
    pub fn children(self) -> Vec<Win> {
        let mut found = Vec::new();
        let _ = unsafe { EnumChildWindows(Some(self.h()), Some(collect), LPARAM(&raw mut found as isize)) };
        found
    }
    pub fn all() -> Vec<Win> {
        let mut found = Vec::new();
        let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut found as isize)) };
        found
    }
    pub fn foreground() -> Win {
        Win::from(unsafe { GetForegroundWindow() })
    }
    pub fn is_chrome(self) -> bool {
        process_name(self.pid()).eq_ignore_ascii_case("chrome")
    }
    /// A browser window: a visible, unowned Chrome window with a title
    pub fn is_browser(self) -> bool {
        self.visible() && self.is_browser_frame()
    }
    /// The same, also while it is hidden, as the windows kept for agents are between uses
    pub fn is_browser_frame(self) -> bool {
        self.class() == BROWSER_CLASS && self.owner().is_none() && !self.text().is_empty() && self.is_chrome()
    }
    pub fn browsers() -> Vec<Win> {
        Win::all().into_iter().filter(|w| w.is_browser()).collect()
    }
    pub fn describe(self) -> Value {
        json!({ "id": self.0, "title": self.text(), "chromePid": self.pid(), "rect": self.rect(), "minimized": self.minimized(), "foreground": Win::foreground() == self })
    }
}
impl From<HWND> for Win {
    fn from(h: HWND) -> Win {
        Win(h.0 as isize)
    }
}
unsafe extern "system" fn collect(h: HWND, found: LPARAM) -> BOOL {
    unsafe { (*(found.0 as *mut Vec<Win>)).push(Win::from(h)) };
    true.into()
}

/// A process's name by its id, remembered for a few seconds, since the watcher asks four times a second
fn process_name(pid: u32) -> String {
    static KNOWN: LazyLock<Mutex<HashMap<u32, (String, Instant)>>> = LazyLock::new(Mutex::default);
    if let Some((name, at)) = lock(&KNOWN).get(&pid)
        && at.elapsed() < Duration::from_secs(5)
    {
        return name.clone();
    }
    let name = crate::sys::program_of(pid).and_then(|p| p.file_stem().map(|s| s.to_string_lossy().into_owned())).unwrap_or_default();
    let mut known = lock(&KNOWN);
    if known.len() > 4096 {
        known.clear();
    }
    known.insert(pid, (name.clone(), Instant::now()));
    name
}

/// A window Chrome owns that is not a browser window: a file dialog, a box over one, or one of Chrome's own prompts and
/// bubbles. Also a prompt of Windows itself.
#[derive(Clone, Debug)]
pub struct Seen {
    pub win: Win,
    /// save, open, folder, box, bubble, system or credential
    pub kind: &'static str,
    /// Set for prompts of Windows
    pub process: Option<String>,
    pub title: String,
    /// The browser window it belongs to, when known
    pub browser: Win,
    pub first_seen: i64,
}
impl Seen {
    pub fn json(&self) -> Value {
        let mut v = json!({ "id": self.win.0, "kind": if self.kind == "bubble" { "prompt" } else { self.kind }, "title": self.title, "firstSeen": self.first_seen, "rect": self.win.rect() });
        if let Some(process) = &self.process {
            v["process"] = json!(process);
        }
        if !self.browser.is_none() {
            v["window"] = self.browser.describe();
        }
        v
    }
    pub fn is_file_dialog(&self) -> bool {
        ["save", "open", "folder"].contains(&self.kind)
    }
}

/// What a top-level window is, when it is one this helper cares about
fn classify(win: Win) -> Option<Seen> {
    if !win.visible() {
        return None;
    }
    // The class first, since it costs nothing, then the process for the few that qualify
    let class = win.class();
    let of_chrome = class == DIALOG_CLASS || class.starts_with("Chrome_WidgetWin_");
    let process = process_name(win.pid()).to_lowercase();
    let seen = |kind, process, browser: Win| Some(Seen { win, kind, process, title: win.text(), browser, first_seen: 0 });
    let browser = || Some(win.root()).filter(|r| *r != win && r.is_browser_frame()).unwrap_or_default();
    match process.as_str() {
        // Windows does not say which program raised these. A sign-in prompt owned by a Chrome window is tied to it.
        "credentialuibroker" | "consent" if !win.text().is_empty() => seen("credential", Some(process), browser()),
        "pickerhost" if !win.text().is_empty() => seen("system", Some(process), Win(0)),
        "chrome" if of_chrome => {
            let owner = win.owner();
            if class == DIALOG_CLASS {
                let over = !owner.is_none() && owner.class() == DIALOG_CLASS;
                return seen(if over { "box" } else { file_dialog_kind(win) }, None, browser());
            }
            let [_, _, width, height] = win.rect();
            if owner.is_none() || width < 8 || height < 8 { None } else { seen("bubble", None, browser()) }
        }
        _ => None,
    }
}

/// An Open dialog has the file name combo box numbered 1148. A Save As dialog has a file name edit numbered 1001. The
/// folder picker shows a folder box but no file name box. Any other dialog is some box.
fn file_dialog_kind(win: Win) -> &'static str {
    if win.control(1148).is_some() {
        "open"
    } else if win.children().into_iter().any(|c| c.class() == "Edit" && c.control_id() == 1001) {
        "save"
    } else if win.control(1152).is_some() {
        "folder"
    } else {
        "box"
    }
}

// ---------- the watcher ----------

#[derive(Default)]
struct Watcher {
    seen: HashMap<Win, Seen>,
    reported_bubbles: HashSet<Win>,
    started: bool,
}
static WATCHER: LazyLock<Mutex<Watcher>> = LazyLock::new(Mutex::default);
type Filter = Box<dyn Fn(&Seen) -> bool + Send>;
/// Matches the dialog a running request will answer, so only that one is reported as being answered
static ANSWERING: Mutex<Option<Filter>> = Mutex::new(None);

pub fn answering(filter: Option<Filter>) {
    *lock(&ANSWERING) = filter;
}

fn event(name: &str, data: Value) {
    emit(&json!({ "type": "event", "event": name, "data": data }));
}

/// Looks once for Chrome's own windows, remembers when each was first seen, and reports each that appears, changes or goes
fn poll() {
    let current: Vec<Seen> = Win::all().into_iter().filter_map(classify).collect();
    let mut watcher = lock(&WATCHER);
    let now = now_ms();
    let mut news = Vec::new();
    for mut seen in current.iter().cloned() {
        let old = watcher.seen.get(&seen.win).cloned();
        let name = match &old {
            // A dialog's controls can arrive after its window, so its kind or owner can change
            Some(old) => {
                seen.first_seen = old.first_seen;
                if old.kind == seen.kind && old.browser == seen.browser { None } else { Some("dialog.changed") }
            }
            // What was already open when the helper started has an unknown age, so it never counts as appearing after a click
            None => {
                seen.first_seen = if watcher.started { now } else { 0 };
                Some("dialog.appeared")
            }
        };
        watcher.seen.insert(seen.win, seen.clone());
        match name {
            Some("dialog.appeared") if seen.kind == "bubble" => report_bubble(seen),
            Some(name) if seen.kind != "bubble" => {
                let mut data = seen.json();
                data["answering"] = json!(lock(&ANSWERING).as_ref().is_some_and(|filter| filter(&seen)));
                news.push((name, data));
            }
            _ => {}
        }
    }
    let gone: Vec<Win> = watcher.seen.keys().filter(|w| !current.iter().any(|c| c.win == **w)).copied().collect();
    for win in gone {
        let seen = watcher.seen.remove(&win).unwrap();
        if seen.kind == "bubble" && !watcher.reported_bubbles.remove(&win) {
            continue;
        }
        news.push(("dialog.gone", json!({ "id": win.0, "kind": if seen.kind == "bubble" { "prompt" } else { seen.kind }, "title": seen.title })));
    }
    watcher.started = true;
    for (name, data) in news {
        event(name, data);
    }
}

/// A bubble is reported only once it has settled and shows buttons: a permission request, a save-password offer, a
/// restore-pages prompt. Tab previews and suggestion lists are not.
fn report_bubble(seen: Seen) {
    std::thread::spawn(move || {
        pause(300);
        if !seen.win.visible() {
            return;
        }
        let mut data = prompts::read(&seen, 1500, false);
        if data["buttons"].as_array().is_none_or(Vec::is_empty) || !data["items"].is_null() {
            return;
        }
        data["answering"] = json!(false);
        let mut watcher = lock(&WATCHER);
        // Still there, and still the same window owning it
        if watcher.seen.get(&seen.win).is_some_and(|now| now.browser == seen.browser) && seen.win.visible() {
            watcher.reported_bubbles.insert(seen.win);
            event("dialog.appeared", data);
        }
    });
}

pub fn snapshot() -> Vec<Seen> {
    poll();
    let mut all: Vec<Seen> = lock(&WATCHER).seen.values().cloned().collect();
    all.sort_by_key(|s| (s.first_seen, s.win.0));
    all
}

// ---------- the request's deadline and its limits ----------

static DUE: AtomicI64 = AtomicI64::new(0);
/// When this request chose a saved login. A sign-in prompt first seen from then on is Chrome asking Windows to verify the
/// user, whichever program shows it. Before that, and in every other request, only a prompt a Chrome window owns is
/// Chrome's.
static CHOSE_LOGIN_AT: AtomicI64 = AtomicI64::new(i64::MAX);
static EXIT_AFTER_REPLY: AtomicBool = AtomicBool::new(false);

pub fn time_left() -> i64 {
    (DUE.load(SeqCst) - now_ms()).max(0)
}
/// A wait or a bounded call gets at most what the request has left. With nothing left it does not start, and not_done says
/// what that leaves undone.
pub fn at_most(cap: i64, not_done: &str) -> Outcome<i64> {
    match time_left() {
        0 => Err(fail("EXPIRED", not_done)),
        left => Ok(cap.min(left)),
    }
}
/// Before each step that changes something: time left, the user not back at Chrome, and no Windows sign-in prompt for Chrome waiting for the user, which
/// a desktop action could bury or answer
pub fn before(not_done: &str) -> Outcome<()> {
    at_most(1, not_done)?;
    input::undisturbed(not_done)?;
    no_sign_in_prompt(not_done)
}
/// The same inside a bounded step, right before it acts. Looking for what to act on can have taken the step's whole time, and then nobody
/// waits for it any more.
pub fn still_in_time(due: i64, not_done: &str) -> Outcome<()> {
    if now_ms() < due { Ok(()) } else { Err(fail("EXPIRED", not_done)) }
}
pub fn login_chosen() {
    CHOSE_LOGIN_AT.store(now_ms(), SeqCst);
}

/// Runs work with a time limit, so a call into a window that hangs can never hold the helper. One that overruns is left on
/// its own thread. Too many of those, and the helper ends after its reply, so its owner starts a fresh one.
pub fn bounded<T: Send + 'static>(what: &str, limit: i64, work: impl FnOnce() -> Outcome<T> + Send + 'static) -> Outcome<T> {
    static LEFT: AtomicI64 = AtomicI64::new(0);
    let (send, done) = channel();
    let worker = std::thread::spawn(move || {
        let result = uia::in_apartment(work);
        let _ = send.send(result);
    });
    match done.recv_timeout(Duration::from_millis(limit.max(1) as u64)) {
        Ok(result) => result,
        Err(RecvTimeoutError::Disconnected) => Err(fail("INTERNAL", format!("{what} failed"))),
        Err(RecvTimeoutError::Timeout) => {
            if LEFT.fetch_add(1, SeqCst) + 1 >= 4 {
                EXIT_AFTER_REPLY.store(true, SeqCst);
            }
            std::thread::spawn(move || {
                let _ = worker.join();
                LEFT.fetch_sub(1, SeqCst);
            });
            Err(fail("TIMEOUT", format!("{what} did not answer within {limit} ms")))
        }
    }
}
/// The same for a call that changes something, such as pressing a button: if it times out it may still act later, so the
/// helper says that the outcome is unknown and then exits, which ends it
pub fn bounded_act<T: Send + 'static>(what: &str, limit: i64, work: impl FnOnce() -> Outcome<T> + Send + 'static) -> Outcome<T> {
    bounded(what, limit, work).map_err(|error| {
        if error.code != "TIMEOUT" {
            return error;
        }
        EXIT_AFTER_REPLY.store(true, SeqCst);
        fail("TIMEOUT", format!("{what} did not answer within {limit} ms, so whether it acted is unknown. Check the page and the open prompts before trying again.")).with("outcomeUnknown", true)
    })
}

// ---------- sign-in prompts of Windows ----------

/// Sign-in prompts that appeared after a saved login was chosen: Chrome's own check of the user, which no Chrome window
/// owns. Each one counts until it closes.
static RAISED: LazyLock<Mutex<HashSet<Win>>> = LazyLock::new(Mutex::default);

/// A sign-in prompt for Chrome among those open: one a Chrome window owns, or one first seen since a saved login was chosen.
/// Any other program's prompt is left out, since it is no reason to stop.
fn for_chrome(open: &[Seen], since: i64, raised: &mut HashSet<Win>) -> Option<Seen> {
    raised.retain(|w| open.iter().any(|s| s.win == *w));
    raised.extend(open.iter().filter(|s| s.first_seen >= since).map(|s| s.win));
    open.iter().find(|s| !s.browser.is_none() || raised.contains(&s.win)).cloned()
}
pub fn sign_in_prompt() -> Option<Seen> {
    let open: Vec<Seen> = snapshot().into_iter().filter(|s| s.kind == "credential").collect();
    for_chrome(&open, CHOSE_LOGIN_AT.load(SeqCst), &mut lock(&RAISED))
}
pub fn user_only(prompt: &Seen, message: impl Into<String>) -> Failure {
    fail("USER_ONLY_PROMPT", message).with("prompt", json!({ "kind": "windows_security", "title": prompt.title, "process": prompt.process, "id": prompt.win.0 }))
}
/// While such a prompt is open Chrome may not respond, so a desktop step stops at once and names it instead of acting behind
/// it
fn no_sign_in_prompt(not_done: &str) -> Outcome<()> {
    sign_in_prompt().map_or(Ok(()), |prompt| Err(user_only(&prompt, not_done)))
}

// ---------- requests ----------

pub fn emit(message: &Value) {
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(format!("{message}\n").as_bytes());
    let _ = out.flush();
}

struct Asked {
    answers: Receiver<Value>,
    id: Value,
}
static ASKED: Mutex<Option<Asked>> = Mutex::new(None);

/// Asks the server, through the request's own id, whether the page still has the element at this point (in CSS pixels of the
/// viewport) in its tab. Returns only on a yes.
pub fn confirm(x: f64, y: f64, not_done: &str) -> Outcome<()> {
    let guard = lock(&ASKED);
    let asked = guard.as_ref().expect("a request is being handled");
    while asked.answers.try_recv().is_ok() {}
    emit(&json!({ "type": "confirm", "id": asked.id, "point": { "x": x, "y": y } }));
    loop {
        let wait = at_most(30_000, not_done)?;
        let Ok(answer) = asked.answers.recv_timeout(Duration::from_millis(wait as u64)) else {
            return Err(fail("EXPIRED", format!("The page was not checked in time. {not_done}")));
        };
        if answer["id"] != asked.id {
            continue;
        }
        if answer["go"] == true {
            return Ok(());
        }
        let why = answer["message"].as_str().unwrap_or("The page did not confirm the element at that point.");
        return Err(fail(answer["code"].as_str().unwrap_or("NOT_INTERACTABLE"), format!("{why} {not_done}")));
    }
}

/// Tells the server that the press goes out now, so a dialog that opens from here on can be the press's own
pub fn pressing() {
    if let Some(asked) = lock(&ASKED).as_ref() {
        emit(&json!({ "type": "pressing", "id": asked.id, "at": now_ms() }));
    }
}

/// One desktop action at a time across every helper this user runs
fn on_desktop(work: impl FnOnce() -> Outcome) -> Outcome {
    no_sign_in_prompt("Nothing was done.")?;
    struct Held(HANDLE);
    impl Drop for Held {
        fn drop(&mut self) {
            unsafe {
                let _ = ReleaseMutex(self.0);
                let _ = CloseHandle(self.0);
            }
        }
    }
    let name = crate::sys::wide(r"Local\easy-browser-use-helper-desktop");
    let mutex = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) }.map_err(|error| fail("INTERNAL", error.message()))?;
    let wait = at_most(30_000, "Nothing was done.")?;
    let got = unsafe { WaitForSingleObject(mutex, wait as u32) };
    if got != WAIT_OBJECT_0 && got != WAIT_ABANDONED {
        let _ = unsafe { CloseHandle(mutex) };
        return Err(fail("EXPIRED", "Another desktop action held the desktop the whole time, so this step was not started."));
    }
    let _held = Held(mutex);
    before("Nothing was done.")?;
    work()
}

fn dispatch(op: &str, p: &Value) -> Outcome {
    match op {
        "ping" => Ok(json!({ "version": *VERSION, "pid": std::process::id(), "now": now_ms() })),
        "windows" => {
            let front = Win::foreground();
            let native: Vec<Value> = snapshot().iter().map(Seen::json).collect();
            Ok(json!({ "windows": Win::browsers().into_iter().map(Win::describe).collect::<Vec<_>>(), "native": native, "foreground": if front.is_browser() { json!(front.0) } else { Value::Null } }))
        }
        "file_dialog.save" => on_desktop(|| files::answer(p, "save", false)),
        "file_dialog.open" => on_desktop(|| files::answer(p, "open", false)),
        "file_dialog.cancel" => on_desktop(|| files::answer(p, "any", true)),
        "prompts.list" => prompts::list(p),
        "prompts.press" => on_desktop(|| prompts::press(p)),
        "saved_login.pick" => on_desktop(|| login::pick(p)),
        "input.post" => on_desktop(|| input::post(p)),
        "window.light" => stage::light(p),
        "window.keep" => stage::keep(p),
        "window.unlight" => stage::unlight(p),
        "window.front" => on_desktop(|| input::front(p)),
        "window.expect" => stage::expect(p),
        "window.claim" => stage::claim(p),
        "window.which" => stage::which(p),
        "window.free" => stage::free(p),
        "window.give" => stage::give(p),
        _ => Err(fail("INVALID_ARGUMENT", format!("Unknown op '{op}'"))),
    }
}

fn handle(request: &Value) {
    let started = Instant::now();
    let p = &request["params"];
    let limit = p["timeoutMs"].as_i64().unwrap_or(15_000).clamp(0, 600_000);
    DUE.store(now_ms() + limit, SeqCst);
    CHOSE_LOGIN_AT.store(i64::MAX, SeqCst);
    let result = std::panic::catch_unwind(|| dispatch(request["op"].as_str().unwrap_or(""), p));
    let result = result.unwrap_or_else(|_| Err(fail("INTERNAL", "The desktop action stopped unexpectedly. Check the open prompts for anything it may have left.")));
    let mut reply = match result {
        Ok(result) => json!({ "ok": true, "result": result }),
        Err(error) => json!({ "ok": false, "error": { "code": error.code, "message": error.message, "data": error.data } }),
    };
    reply["type"] = json!("response");
    reply["id"] = request["id"].clone();
    reply["ms"] = json!(started.elapsed().as_millis() as u64);
    emit(&reply);
}

/// Puts back what this helper changed on the desktop, then ends
fn leave(code: i32) -> ! {
    stage::put_back_own();
    std::process::exit(code);
}

pub fn run(args: &[String]) -> i32 {
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
    uia::join_apartment();
    // Windows would put a window of its own over one of this program's that hangs, and the server could not tell whose has the front
    unsafe { DisableProcessWindowsGhosting() };
    if let Some(parent) = args.iter().position(|a| a == "--parent").and_then(|at| args.get(at + 1)?.parse().ok()) {
        std::thread::spawn(move || {
            crate::sys::wait_for_end(parent);
            leave(0);
        });
    }
    stage::put_back_left();
    stage::watch();
    emit(&json!({ "type": "ready", "version": *VERSION, "pid": std::process::id() }));
    // What is open now is announced first, with firstSeen 0, so a dialog that opened while no helper ran is not missed, and is
    // never taken as appearing after a click
    poll();
    std::thread::spawn(|| {
        loop {
            pause(250);
            let _ = std::panic::catch_unwind(poll);
        }
    });
    // Requests are read on their own thread, so a closed input ends the helper at once, even in the middle of a request: its
    // owner is gone and a new one will start a new helper. A confirmation goes to the request being handled, not into the
    // queue.
    let (queue, requests) = channel::<Value>();
    let (confirmations, answers) = channel::<Value>();
    *lock(&ASKED) = Some(Asked { answers, id: Value::Null });
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().split(b'\n') {
            let Ok(line) = line else { break };
            let Ok(message) = serde_json::from_slice::<Value>(&line) else { continue };
            let _ = match message["type"].as_str() {
                Some("confirm") => confirmations.send(message),
                Some("exit") => break,
                _ => queue.send(message),
            };
        }
        leave(0);
    });
    for request in requests {
        if let Some(asked) = lock(&ASKED).as_mut() {
            asked.id = request["id"].clone();
        }
        handle(&request);
        if EXIT_AFTER_REPLY.load(SeqCst) {
            leave(75);
        }
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(win: isize, first_seen: i64, browser: isize) -> Seen {
        Seen { win: Win(win), kind: "credential", process: None, title: "Windows Security".into(), browser: Win(browser), first_seen }
    }

    /// since is when the request chose a saved login, or i64::MAX for one that chose none
    fn stops(open: &[&Seen], since: i64, raised: &mut HashSet<Win>) -> Option<isize> {
        for_chrome(&open.iter().map(|s| (*s).clone()).collect::<Vec<_>>(), since, raised).map(|s| s.win.0)
    }

    #[test]
    fn only_a_sign_in_prompt_for_chrome_stops_a_step() {
        let mut raised = HashSet::new();
        let other = prompt(1, 1000, 0);
        assert_eq!(stops(&[&other], 2000, &mut raised), None, "another program's earlier prompt");
        assert_eq!(stops(&[&other, &prompt(2, 1000, 77)], 2000, &mut raised), Some(2), "a prompt Chrome owns");
        assert_eq!(stops(&[&prompt(5, 2500, 0)], i64::MAX, &mut raised), None, "another program's prompt during a request that chose no saved login");
        assert!(raised.is_empty());
        let during = prompt(3, 2500, 0);
        assert_eq!(stops(&[&other, &during], 2000, &mut raised), Some(3), "a prompt that appeared after a saved login was chosen");
        assert_eq!(stops(&[&other, &during], i64::MAX, &mut raised), Some(3), "the same prompt in a later request while it is open");
        assert_eq!(stops(&[&other], 9000, &mut raised), None, "once closed it is forgotten");
        assert!(raised.is_empty());
        assert_eq!(stops(&[&prompt(4, 0, 0)], 2000, &mut raised), None, "a prompt open before the helper started");
    }
}
