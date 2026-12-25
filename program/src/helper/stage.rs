//! Pages drawn out of sight. Chrome draws a page only in a window that shows, so for one step the helper makes the window
//! fully transparent, lets clicks pass through it, and puts it on top without activating it. Each window is on record on
//! disk before it changes, so whatever starts next puts it back when this helper is gone, and none stays that way for
//! longer than a step can take.
//!
//! The windows the extension keeps for agents are transparent from the moment Chrome makes them, and hidden between steps.
//! What such a window opens, such as a list, a prompt or a file dialog, is kept out of sight the same way, and the front goes
//! back to the user when one of them takes it.
use super::{
    desktop::*,
    input::{at_bounds, find_browser, give_front, join_turn, still_for},
};
use crate::{common::*, sys};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, AtomicU32, Ordering::Relaxed},
    },
};
use windows::{
    Win32::{
    Foundation::*,
    System::Threading::{AttachThreadInput, GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_TIME_CRITICAL},
    UI::{Accessibility::*, HiDpi::GetDpiForWindow, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
},
    core::w,
};

/// How long a window stays drawn unless the server says that it is still in use
const LIMIT_MS: i64 = 40_000;
const CLEAR: isize = (WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0) as isize;

/// What this helper changed about a window, and how it was before
#[derive(Clone, Debug, Default)]
struct Changed {
    win: Win,
    /// Its Chrome, by process id and when that process began, since Windows gives a closed window's handle to another
    chrome: (u32, u64),
    /// Out of sight, on top, with this extended style before
    lit: Option<isize>,
    /// Closed to input for the moment of a press
    shut: bool,
    /// A press made it the active window, which a menu it opened may need, until its light goes out
    pressed: bool,
    minimized: bool,
    /// The window it was behind
    above: Win,
    /// The user's own window rather than one the extension keeps hidden for agents
    own: bool,
    /// Made a moment ago, and out of sight until it is known whose it is
    new: bool,
    /// The log says already that it could not be put back yet
    told: bool,
    until: i64,
}
/// Every change to a window and its way back runs under this lock, one at a time
static CHANGED: LazyLock<Mutex<HashMap<isize, Changed>>> = LazyLock::new(Mutex::default);

fn record(win: Win) -> PathBuf {
    STATE.join(format!("window-{}.json", win.0))
}
fn process_of(win: Win) -> (u32, u64) {
    let pid = win.pid();
    (pid, sys::began(pid))
}
impl Changed {
    fn new(win: Win) -> Changed {
        Changed { win, chrome: process_of(win), until: now_ms() + LIMIT_MS, ..Changed::default() }
    }
    fn write(&self) -> Outcome<()> {
        let v = json!({ "window": self.win.0, "pid": self.chrome.0, "began": self.chrome.1, "style": self.lit, "shut": self.shut, "minimized": self.minimized, "above": self.above.0, "own": self.own, "new": self.new, "helper": std::process::id() });
        write_json(&record(self.win), &v).map_err(|error| fail("INTERNAL", format!("The window could not be put on record ({error}), so it was left as it is.")))
    }
    fn read(from: &Value) -> Option<Changed> {
        let at = |key: &str| from[key].as_i64().map(|n| n as isize);
        let chrome = (from["pid"].as_u64()? as u32, from["began"].as_u64()?);
        Some(Changed { win: Win(at("window")?), chrome, lit: at("style"), shut: from["shut"] == true, minimized: from["minimized"] == true, above: Win(at("above").unwrap_or(0)), own: from["own"] == true, new: from["new"] == true, ..Changed::default() })
    }
    /// Whether the handle still names the window that was changed
    fn same_window(&self) -> bool {
        self.win.exists() && self.win.class() == BROWSER_CLASS && process_of(self.win) == self.chrome
    }
}

fn style(win: Win) -> isize {
    unsafe { GetWindowLongPtrW(win.h(), GWL_EXSTYLE) }
}
fn show(win: Win, how: SHOW_WINDOW_CMD) {
    let _ = unsafe { ShowWindow(win.h(), how) };
}
fn order(win: Win, after: HWND) {
    let _ = unsafe { SetWindowPos(win.h(), Some(after), 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) };
}
fn open_to_input(win: Win, open: bool) {
    let _ = unsafe { EnableWindow(win.h(), open) };
}

pub fn light(p: &Value) -> Outcome {
    if sys::screen_locked() {
        return Err(fail("SCREEN_LOCKED", "The screen is locked, and Chrome draws no page until it is unlocked."));
    }
    told_chromes(p);
    let token = p["token"].as_i64().unwrap_or(0) as isize;
    let own = p["window"]["own"] == true;
    let known = lock(&CHANGED).get(&token).filter(|c| c.lit.is_some()).map(|c| c.win);
    let win = match known {
        Some(win) => win,
        None if own || p["window"]["id"].is_number() => find_browser(p, true)?.unwrap_or_default(),
        None => hidden_window(p["window"]["title"].as_str().unwrap_or(""))?,
    };
    if win.hung() {
        return Err(fail("NOT_RESPONDING", format!("'{}' is not responding, so it was left as it is", win.text())));
    }
    if !own && !is_agents(win) {
        hide_new(win);
    }
    let mut all = lock(&CHANGED);
    let again = all.get(&win.0).is_some_and(|c| c.lit.is_some());
    if !again {
        if own && Win::foreground() == win && !win.minimized() {
            return Ok(json!({ "token": null, "showing": true })); // the user is in it, so it shows already
        }
        let above = unsafe { GetWindow(win.h(), GW_HWNDPREV) }.map_or(Win(0), Win::from);
        let lit = Changed { lit: Some(if own { style(win) } else { usual_style(win) }), minimized: win.minimized(), above, own, ..Changed::new(win) };
        lit.write()?;
        all.insert(win.0, lit);
    }
    let lit = all[&win.0].clone();
    if let Err(error) = if lit.own { veil(win) } else { veil_agents(win) } {
        put_back(&mut all, win);
        return Err(error);
    }
    // Chrome looks again at what is covered only when a window is shown anew, so one that shows already is minimized first
    if again || (lit.own && !lit.minimized) {
        show(win, SW_SHOWMINNOACTIVE);
    }
    drop(all);
    look_for_new(); // the page can open a popup from here on
    show(win, SW_SHOWNOACTIVATE);
    if !lit.own && agents_title(&win.text()) {
        fit(win);
    }
    order(win, HWND_TOPMOST);
    Ok(json!({ "token": win.0 }))
}

/// Chrome gives a new window the size of the user's last one, which can be too small for a page to look as it should
fn fit(win: Win) {
    let scale = f64::from(unsafe { GetDpiForWindow(win.h()) }.max(96)) / 96.0;
    let pixels = |side: f64| (side * scale) as i32;
    let [_, _, width, height] = win.rect();
    if width < pixels(1000.0) || height < pixels(700.0) {
        let _ = unsafe { SetWindowPos(win.h(), None, 0, 0, width.max(pixels(1280.0)), height.max(pixels(860.0)), SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE) };
    }
}

/// A window the extension keeps for agents, by its title, which no other window has. It is hidden between uses.
fn hidden_window(title: &str) -> Outcome<Win> {
    let end = now_ms() + 1500.min(time_left());
    loop {
        let hits: Vec<Win> = if title.is_empty() { vec![] } else { Win::all().into_iter().filter(|w| w.class() == BROWSER_CLASS && w.text().starts_with(title) && w.is_chrome()).collect() };
        if let [win] = hits[..] {
            return Ok(win);
        }
        if now_ms() >= end {
            return Err(fail(if hits.is_empty() { "NO_WINDOW" } else { "AMBIGUOUS" }, format!("{} Chrome windows are titled '{title}'", hits.len())));
        }
        pause(50);
    }
}

/// A page still in use stays drawn for another while
pub fn keep(p: &Value) -> Outcome {
    if let Some(lit) = lock(&CHANGED).get_mut(&(p["token"].as_i64().unwrap_or(0) as isize)) {
        lit.until = now_ms() + LIMIT_MS;
    }
    Ok(json!({}))
}

pub fn unlight(p: &Value) -> Outcome {
    let win = Win(p["token"].as_i64().unwrap_or(0) as isize);
    Ok(json!({ "back": put_back(&mut lock(&CHANGED), win) }))
}

/// Closes a window to input while a press is sent to it, so the press cannot bring it forward, and opens it again whatever the
/// press does
pub fn shut_for<T>(win: Win, press: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    // Chrome closes a window to input itself while a dialog is over it, and opens it again after
    if !unsafe { IsWindowEnabled(win.h()) }.as_bool() {
        return press();
    }
    {
        let mut all = lock(&CHANGED);
        let entry = all.entry(win.0).or_insert_with(|| Changed::new(win));
        entry.shut = true;
        entry.pressed = true;
        if is_agents(win) {
            *lock(&PRESSED) = now_ms();
        }
        entry.write()?;
        open_to_input(win, false);
    }
    let result = press();
    let mut all = lock(&CHANGED);
    open_to_input(win, true);
    if let Some(entry) = all.get_mut(&win.0) {
        entry.shut = false;
        if entry.lit.is_none() || entry.write().is_err() {
            put_back(&mut all, win);
        }
    }
    result
}

/// Puts a window back and says whether it is seen as it was. One that is not stays on record and is tried again.
fn put_back(all: &mut HashMap<isize, Changed>, win: Win) -> bool {
    let Some(was) = all.get(&win.0).cloned() else { return true };
    if was.same_window() {
        restore(&was);
        if (was.own || was.new) && was.lit.is_some() && style(win) & CLEAR & !was.lit.unwrap_or_default() != 0 {
            if !was.told {
                log_to("helper.log", &format!("a window could not be put back yet ({})", win.0));
            }
            let again = all.get_mut(&win.0).unwrap();
            (again.told, again.until) = (true, now_ms() + 1000);
            return false;
        }
    }
    all.remove(&win.0);
    let _ = std::fs::remove_file(record(win));
    true
}

fn restore(was: &Changed) {
    let win = was.win;
    if was.shut {
        open_to_input(win, true);
    }
    let Some(before) = was.lit else { return };
    if was.new {
        return look(win, before);
    }
    if !was.own {
        show(win, SW_HIDE);
        order(win, HWND_NOTOPMOST);
        return rest(win);
    }
    let front = Win::foreground() == win;
    order(win, HWND_NOTOPMOST);
    if !front {
        if was.minimized {
            show(win, SW_SHOWMINNOACTIVE);
        } else {
            order(win, if was.above.exists() { was.above.h() } else { HWND_BOTTOM });
        }
    }
    look(win, before);
}

// ---------- the agents' windows, and what they open ----------

/// The windows kept for agents: the extension's own, and popups their pages opened
static AGENTS: LazyLock<Mutex<HashSet<Win>>> = LazyLock::new(Mutex::default);
/// Chrome windows made while one for agents is expected, or while an agent's page is drawn, since that page can open a popup:
/// each with its own look and when it was made. They are transparent from the start, before Chrome shows them, until it is
/// known whose they are.
static NEW: LazyLock<Mutex<HashMap<Win, (isize, i64)>>> = LazyLock::new(Mutex::default);
/// Whether a window Chrome makes now is to be veiled, and the processes it can come from. Kept ready, since there is no time to
/// find them out when one is made.
static LOOKED_FOR: AtomicBool = AtomicBool::new(false);
static CHROMES: LazyLock<Mutex<HashSet<u32>>> = LazyLock::new(Mutex::default);
/// The Chromes the extension runs in, as the server says. The windows of any other are nothing to this helper. Empty when the server
/// does not know, and then a new window of every Chrome is looked at, so none for agents is seen.
static AGENTS_CHROMES: LazyLock<Mutex<HashSet<u32>>> = LazyLock::new(Mutex::default);
fn told_chromes(p: &Value) {
    *lock(&AGENTS_CHROMES) = p["chromes"].as_array().into_iter().flatten().filter_map(|pid| Some(pid.as_u64()? as u32)).collect();
}
fn look_for_new() {
    let on = now_ms() < *lock(&EXPECTED) || lock(&CHANGED).values().any(|c| c.lit.is_some() && !c.own && !c.new);
    if on {
        let mut known = lock(&AGENTS_CHROMES).clone();
        if known.is_empty() {
            known = Win::all().into_iter().filter(|w| w.is_browser_frame()).map(Win::pid).collect();
        }
        *lock(&CHROMES) = known;
    }
    LOOKED_FOR.store(on, Relaxed);
}
/// Until when a window for agents is expected
static EXPECTED: Mutex<i64> = Mutex::new(0);
/// A new window nobody claimed by then is the user's
const CLAIM_MS: i64 = 500;
/// The same for one that comes right after a press in an agent's page, which is most likely the popup that press opened. On a busy
/// computer Chrome says seconds later whose it is.
const AFTER_PRESS_MS: i64 = 4000;
/// Whether a title is the one the extension gives its own windows: its name and a word of eight hex digits. A page of the user's
/// that only begins with the name is not.
fn agents_title(title: &str) -> bool {
    let Some(rest) = title.strip_prefix("Easy Browser Use ") else { return false };
    let word = rest.split(' ').next().unwrap_or("");
    word.len() == 8 && word.bytes().all(|b| b.is_ascii_hexdigit()) && (rest.len() == 8 || rest[8..].starts_with(" - "))
}
/// When a press last went to an agents' page. A new window that takes the front right after is the popup it opened.
static PRESSED: Mutex<i64> = Mutex::new(0);
/// The new window the front was taken from. Should it turn out to be the user's, they get it back.
static TAKEN: Mutex<Win> = Mutex::new(Win(0));
/// This program's own window while it has the front in place of the user's
static STANDS_IN: Mutex<Win> = Mutex::new(Win(0));
pub fn stand_in(win: Win) {
    *lock(&STANDS_IN) = win;
}
pub fn stands_in() -> Win {
    *lock(&STANDS_IN)
}
/// The last windows in front that no agents' window opened, the latest at the end. More than one, since a program can say that a window
/// of its has the front which never shows and is gone a moment later.
static USERS: Mutex<Vec<Win>> = Mutex::new(Vec::new());
fn users(win: Win) {
    let mut all = lock(&USERS);
    all.retain(|w| *w != win && w.exists());
    all.push(win);
    let over = all.len().saturating_sub(16);
    all.drain(..over);
}

/// The extension is about to open a window for agents
pub fn expect(p: &Value) -> Outcome {
    told_chromes(p);
    *lock(&EXPECTED) = now_ms() + 5000;
    look_for_new();
    Ok(json!({}))
}
/// Every Chrome window in the order it was made, as far as this helper was there
static MADE: LazyLock<Mutex<Vec<Win>>> = LazyLock::new(Mutex::default);
fn made(win: Win) {
    let mut all = lock(&MADE);
    all.retain(|w| *w != win);
    all.push(win);
    if all.len() > 400 {
        all.retain(|w| w.exists());
    }
}
/// Whether a window is at a place to within a point or two, as Chrome itself gives it
fn right_at(win: Win, bounds: &Value) -> bool {
    let scale = f64::from(unsafe { GetDpiForWindow(win.h()) }.max(96)) / 96.0;
    let sides = ["left", "top", "width", "height"];
    sides.iter().zip(win.rect()).all(|(side, have)| bounds[*side].as_f64().is_some_and(|want| (f64::from(have) / scale - want).abs() <= 2.0))
}
/// The window the extension means. Its place names it while no other window of Chrome's is there, new or not, since one that was new a
/// moment ago can be known already. When more are, the extension also says how many
/// windows Chrome has at that place and which of them this is in the order Chrome made them, which is the order they were made
/// in here too.
fn meant(p: &Value) -> Outcome<Win> {
    let Some(of) = p["of"].as_u64() else {
        let there: Vec<Win> = Win::all().into_iter().filter(|w| w.class() == BROWSER_CLASS && w.owner().is_none() && at_bounds(*w, &p["bounds"])).collect();
        return match there[..] {
            [win] if lock(&NEW).contains_key(&win) => Ok(win),
            _ => Err(fail("AMBIGUOUS", format!("{} windows are at {}, or none of them is new", there.len(), p["bounds"]))),
        };
    };
    let order = lock(&MADE).clone();
    let mut by_chrome: HashMap<u32, Vec<(Option<usize>, Win)>> = HashMap::new();
    for win in Win::all().into_iter().filter(|w| w.is_browser_frame() && !w.minimized() && right_at(*w, &p["bounds"])) {
        by_chrome.entry(win.pid()).or_default().push((order.iter().position(|w| *w == win), win));
    }
    let nth = p["nth"].as_u64().unwrap_or(u64::MAX) as usize;
    let found = by_chrome.values().map(Vec::len).collect::<Vec<_>>();
    let hits: Vec<Win> = by_chrome
        .into_values()
        .filter(|there| there.len() as u64 == of && there.iter().filter(|(at, _)| at.is_none()).count() <= 1) // the one from before this helper is the oldest
        .filter_map(|mut there| {
            there.sort_by_key(|(at, _)| *at);
            there.get(nth).map(|(_, win)| *win)
        })
        .collect();
    match hits[..] {
        [win] => Ok(win),
        _ => Err(fail("NO_WINDOW", format!("Chrome names {of} windows at {}, and there are {found:?} among {:?}", p["bounds"], Win::all().into_iter().filter(|w| w.is_browser_frame()).map(Win::rect).collect::<Vec<_>>()))),
    }
}
/// This helper's name for a window the extension means, also one that is out of sight
pub fn which(p: &Value) -> Outcome {
    let win = meant(p)?;
    lock(&AGENTS).insert(win);
    Ok(json!({ "id": win.0 }))
}
/// A popup an agent's page opened is the agent's, and goes out of sight as soon as Chrome has shown it
pub fn claim(p: &Value) -> Outcome {
    let win = meant(p)?;
    let end = now_ms() + 400.min(time_left());
    while win.exists() && !win.visible() && now_ms() < end {
        pause(10);
    }
    hide_new(win);
    Ok(json!({ "id": win.0 }))
}
/// A new window that is the user's gets its look back
pub fn free(p: &Value) -> Outcome {
    let mut new = false;
    for win in lock(&NEW).keys() {
        new |= at_bounds(*win, &p["bounds"]);
    }
    if !new {
        return Ok(json!({}));
    }
    let win = meant(p)?;
    if is_agents(win) {
        return Err(fail("NO_WINDOW", "That window is out of sight for an agent"));
    }
    give_back(win);
    Ok(json!({}))
}
fn hide_new(win: Win) {
    lock(&AGENTS).insert(win);
    forget_new(win);
    if agents_title(&win.text()) {
        *lock(&EXPECTED) = 0; // the one expected is here
    }
    let in_front = Win::foreground() == win;
    // It stays transparent, since Chrome may be about to show it
    let _ = veil_agents(win);
    show(win, SW_HIDE);
    if in_front {
        users_front();
    }
    rest(win);
}
/// A popup goes to the user, who sees it from now on
pub fn give(p: &Value) -> Outcome {
    let win = Win(p["window"].as_i64().unwrap_or(0) as isize);
    if !win.exists() || win.class() != BROWSER_CLASS {
        return Err(fail("NO_WINDOW", "The popup's window is gone"));
    }
    lock(&AGENTS).remove(&win);
    lock(&NEW).remove(&win);
    {
        let turn = turn_of(win);
        let _turn = lock(&turn);
        put_back(&mut lock(&CHANGED), win);
        look(win, usual_style(win));
        show(win, SW_SHOWNOACTIVATE);
    }
    let end = now_ms() + 1500.min(time_left());
    while !win.visible() || clear(win) {
        if now_ms() >= end {
            return Err(fail("NOT_VISIBLE", "The popup's window did not show"));
        }
        pause(20);
    }
    Ok(json!({}))
}
/// One change at a time to the look of a window, so the thread that keeps a new one out of sight never undoes its way back. Each
/// window has a turn of its own, since a change waits for Chrome.
fn turn_of(win: Win) -> Arc<Mutex<()>> {
    static TURNS: LazyLock<Mutex<HashMap<Win, Arc<Mutex<()>>>>> = LazyLock::new(Mutex::default);
    let mut all = lock(&TURNS);
    all.retain(|w, turn| Arc::strong_count(turn) > 1 || w.exists());
    all.entry(win).or_default().clone()
}
/// Takes a window off the list of the new ones. Its record on disk goes when nothing else needs it.
fn forget_new(win: Win) -> Option<(isize, i64)> {
    let new = lock(&NEW).remove(&win);
    if new.is_some() {
        let turn = turn_of(win);
        let _turn = lock(&turn);
        if !lock(&CHANGED).contains_key(&win.0) {
            let _ = std::fs::remove_file(record(win));
        }
    }
    new
}
/// A new window that is the user's shows again. Its record stays until it does, and the watcher tries again.
fn give_back(win: Win) {
    let Some((before, _)) = lock(&NEW).remove(&win) else { return };
    let turn = turn_of(win);
    let _turn = lock(&turn);
    if win.exists() {
        look(win, before);
    }
    if win.exists() && style(win) & CLEAR & !before != 0 {
        log_to("helper.log", &format!("a new window of the user's did not show again yet ({})", win.0));
        let again = Changed { lit: Some(before), new: true, told: true, until: now_ms() + 1000, ..Changed::new(win) };
        let _ = again.write();
        lock(&CHANGED).insert(win.0, again);
        return;
    }
    let _ = std::fs::remove_file(record(win));
    if win.exists() && *lock(&TAKEN) == win {
        *lock(&TAKEN) = Win(0);
        give_front(win, Win::foreground());
    }
}
/// Fully shown again, with its own style
fn look(win: Win, before: isize) {
    unsafe {
        let _ = SetLayeredWindowAttributes(win.h(), COLORREF(0), 255, LWA_ALPHA);
        SetWindowLongPtrW(win.h(), GWL_EXSTYLE, before);
    }
}
/// The window that has the front while no agents' window took it, or none
fn theirs() -> Win {
    let stands_in = stands_in();
    if stands_in.is_none() { lock(&USERS).iter().rev().copied().find(|w| w.exists() && w.visible()).unwrap_or_default() } else { stands_in }
}
/// Gives the front back to the window of the user's that had it. Windows refuses now and then, so it is tried until it holds,
/// and stops when the user goes somewhere else.
fn users_front() {
    let front = theirs();
    if front.is_none() {
        return log_to("helper.log", "an agents' window came to the front with no window of the user's to go back to");
    }
    std::thread::spawn(move || {
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL) };
        let began = std::time::Instant::now();
        while began.elapsed().as_millis() < 1000 {
            let now = Win::foreground();
            if !now.is_none() && !is_agents(now.root()) && !lock(&NEW).contains_key(&now) && (now == front || now.pid() != std::process::id()) {
                // Windows tells of a new front a little before it changes, so what is seen at first can be from before
                if began.elapsed().as_millis() > 200 {
                    return;
                }
                pause(1);
                continue;
            }
            give_front(front, now);
            pause(if began.elapsed().as_millis() < 100 { 1 } else { 10 });
        }
        log_to("helper.log", "the front could not be given back to the user's window");
    });
}
/// Finds whose the new windows are: one with the extension's own title is for agents, and one nobody claimed is the user's
fn sort_new() {
    lock(&AGENTS).retain(|w| w.exists()); // Windows gives a closed window's name to another
    let new: Vec<(Win, i64)> = lock(&NEW).iter().map(|(w, (_, at))| (*w, *at)).collect();
    for (win, at) in new {
        if !win.exists() {
            forget_new(win);
        } else if agents_title(&win.text()) {
            hide_new(win);
        } else if !win.visible() && now_ms() - at < 5000 {
            // Chrome has not shown it yet, and would show it as it is after this
        } else if now_ms() - at > (if (0..1500).contains(&(at - *lock(&PRESSED))) { AFTER_PRESS_MS } else { CLAIM_MS }) && now_ms() > *lock(&EXPECTED) || now_ms() - at > 5000 {
            give_back(win);
        }
    }
}

pub fn is_agents(win: Win) -> bool {
    lock(&AGENTS).contains(&win)
}
/// Fully transparent, with clicks passing through it. Its controls work all the same.
fn veil(win: Win) -> Outcome<()> {
    veil_as(win, style(win) | CLEAR)
}
/// The same, out of the taskbar and Alt+Tab, and never the window Windows puts in front when another one closes
const AGENTS_LOOK: isize = (WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0 | WS_EX_TOOLWINDOW.0 | WS_EX_NOACTIVATE.0) as isize;
fn veil_agents(win: Win) -> Outcome<()> {
    veil_as(win, (style(win) | AGENTS_LOOK) & !(WS_EX_APPWINDOW.0 as isize))
}
/// Each change of style waits for the window's own thread, so there is one, and none that changes nothing
fn veil_as(win: Win, new: isize) -> Outcome<()> {
    unsafe {
        if style(win) != new {
            SetWindowLongPtrW(win.h(), GWL_EXSTYLE, new);
        }
        if SetLayeredWindowAttributes(win.h(), COLORREF(0), 0, LWA_ALPHA).is_err() {
            // A window Chrome paints by itself, such as the bubble with a link's address, takes this only once it is layered anew
            SetWindowLongPtrW(win.h(), GWL_EXSTYLE, new & !(WS_EX_LAYERED.0 as isize));
            SetWindowLongPtrW(win.h(), GWL_EXSTYLE, new);
            SetLayeredWindowAttributes(win.h(), COLORREF(0), 0, LWA_ALPHA)?;
        }
        Ok(())
    }
}

/// Whether Windows draws nothing of it
fn clear(win: Win) -> bool {
    let (mut alpha, mut flags) = (255, LAYERED_WINDOW_ATTRIBUTES_FLAGS(0));
    let read = unsafe { GetLayeredWindowAttributes(win.h(), None, Some(&mut alpha), Some(&mut flags)) };
    read.is_ok() && alpha == 0 && flags == LWA_ALPHA && style(win) & CLEAR == CLEAR
}

/// Chrome sets up a new window's look some time between making and showing it, which undoes the transparency, so it is looked
/// after until it has been seen showing and clear for a while. A change of look waits for Chrome's own thread, so each window has a
/// thread of its own here, and the one that listens goes on.
fn hold_veil(win: Win) {
    /// The windows looked after now
    static HELD: LazyLock<Mutex<HashSet<Win>>> = LazyLock::new(Mutex::default);
    if !lock(&HELD).insert(win) {
        return;
    }
    std::thread::spawn(move || {
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL) };
        let began = std::time::Instant::now();
        let mut settled = began;
        let turn = turn_of(win);
        // On record before it changes, so the next helper shows it again should this one end before it is known whose it is
        {
            let _turn = lock(&turn);
            let new = lock(&NEW).get(&win).copied();
            if let Some((before, _)) = new {
                let _ = Changed { lit: Some(before), new: true, ..Changed::new(win) }.write();
            }
        }
        let ours = || is_agents(win.root()) || lock(&NEW).contains_key(&win);
        // One that never shows is looked after for as long as Chrome could take on a computer that has come to a halt. After that
        // the watcher finds it.
        while settled.elapsed().as_millis() < 400 && began.elapsed().as_secs() < 20 && win.exists() && ours() {
            let clear = clear(win);
            if !clear {
                // Asked again in its turn, since it may have been given back meanwhile
                let _turn = lock(&turn);
                if !ours() {
                    break;
                }
                let _ = if win.owner().is_none() { veil_agents(win) } else { veil(win) };
            }
            if !clear || !win.visible() {
                settled = std::time::Instant::now();
            }
            pause(if began.elapsed().as_millis() < 400 { 1 } else { 5 });
        }
        lock(&HELD).remove(&win);
    });
}
/// Whatever of an agents' window shows after all, such as a prompt whose look Chrome set late, goes out of sight again
fn veil_what_shows() {
    if lock(&CHANGED).values().any(|c| c.lit.is_some() && !c.own && !c.new) {
        Win::all().into_iter().filter(|w| w.visible() && is_agents(w.root()) && !clear(*w)).for_each(hold_veil);
    }
}

fn usual_style(win: Win) -> isize {
    style(win) & !AGENTS_LOOK
}

unsafe extern "system" fn seen(_: HWINEVENTHOOK, event: u32, h: HWND, object: i32, _: i32, _: u32, _: u32) {
    if object != OBJID_WINDOW.0 || h.is_invalid() {
        return;
    }
    let win = Win::from(h);
    if event == EVENT_OBJECT_CREATE {
        lock(&AGENTS).remove(&win);
        // Chrome makes a window some 50 ms before it shows it, and nothing here may wait for Chrome's own thread meanwhile
        if LOOKED_FOR.load(Relaxed) && lock(&CHROMES).contains(&win.pid()) {
            let root = win.root();
            if root != win && is_agents(root) {
                hold_veil(win);
            } else if win.class() == BROWSER_CLASS && win.owner().is_none() {
                lock(&NEW).insert(win, (style(win), now_ms()));
                hold_veil(win);
            }
        }
        if win.class() == BROWSER_CLASS && win.owner().is_none() {
            made(win);
        }
        return;
    }
    let root = win.root();
    if event == EVENT_SYSTEM_FOREGROUND {
        let expected = now_ms() < *lock(&EXPECTED) || now_ms() - *lock(&PRESSED) < 2000;
        let new = lock(&NEW).contains_key(&root);
        if is_agents(root) || (expected && new) {
            if new {
                *lock(&TAKEN) = root;
            }
            users_front();
        } else if !new {
            users(win);
        }
        return;
    }
    // Whatever Chrome did to its look on the way
    if lock(&NEW).contains_key(&win) || is_agents(root) {
        hold_veil(win);
    }
}

/// The thread that listens. It owns a window that never shows, for what `rest` needs.
static LISTENER: AtomicU32 = AtomicU32::new(0);

/// Chrome's own thread keeps an active window even while another program is in front, and the page in it believes that it has
/// the focus. When that is an agents' window, another takes its place, so no page of theirs looks attended. With the user in
/// Chrome one of their own windows is active, and nothing is done.
fn rest(win: Win) {
    let _ = unsafe { PostThreadMessageW(LISTENER.load(Relaxed), WM_APP, WPARAM(0), LPARAM(win.0)) };
}
fn put_to_rest(win: Win, parked: Win) {
    let thread = win.thread();
    let mut state = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    if thread == 0 || unsafe { GetGUIThreadInfo(thread, &mut state) }.is_err() || !is_agents(Win::from(state.hwndActive).root()) {
        return;
    }
    {
        // Never while another thread has joined this one's input to the user's window, or the parked window would take their front, and
        // never while the front is on its way to them
        let _alone = join_turn();
        let front = Win::foreground();
        if front.is_none() || front.thread() == thread {
            return;
        }
        unsafe {
            let me = GetCurrentThreadId();
            if AttachThreadInput(me, thread, true).as_bool() {
                let _ = SetActiveWindow(parked.h());
                let _ = AttachThreadInput(me, thread, false);
            }
        }
    }
    if Win::foreground() == parked {
        log_to("helper.log", "the parked window took the front");
        users_front();
    }
}

/// Hears from Windows about each window that is made, each that shows and each that comes to the front, within about a millisecond
fn listen() {
    std::thread::spawn(|| unsafe {
        // A window has to be out of sight before Chrome shows it, also on a busy computer
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL);
        users(Win::foreground());
        let parked = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, w!("Static"), w!(""), WS_POPUP, 0, 0, 0, 0, None, None, None, None).map(Win::from).unwrap_or_default();
        LISTENER.store(GetCurrentThreadId(), Relaxed);
        for event in [EVENT_OBJECT_CREATE, EVENT_OBJECT_SHOW, EVENT_SYSTEM_FOREGROUND] {
            let _ = SetWinEventHook(event, event, None, Some(seen), 0, 0, WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS);
        }
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {
            if message.hwnd.is_invalid() && message.message == WM_APP {
                put_to_rest(Win(message.lParam.0), parked);
            }
            DispatchMessageW(&message);
        }
    });
}

/// Puts the user's own window back the moment they come to it, and any window whose step ran too long
pub fn watch() {
    let kept = |w: &Win| !w.visible() && agents_title(&w.text()) && w.is_browser_frame();
    lock(&AGENTS).extend(Win::all().into_iter().filter(kept));
    listen();
    std::thread::spawn(|| {
        loop {
            sort_new();
            look_for_new();
            veil_what_shows();
            // Chrome can take an agents' window to the front long after Windows told of it
            let (front, now) = (theirs(), Win::foreground());
            if is_agents(now.root()) && !front.is_none() {
                give_front(front, now);
            }
            let busy = {
                let mut all = lock(&CHANGED);
                let due: Vec<Win> = all.values().filter(|c| (c.own && c.lit.is_some() && Win::foreground() == c.win) || now_ms() > c.until).map(|c| c.win).collect();
                for win in due {
                    put_back(&mut all, win);
                }
                all.values().filter(|c| !c.own && !c.new && c.lit.is_some() && !c.pressed).for_each(|c| rest(c.win));
                !all.is_empty()
            };
            pause(if busy || now_ms() < *lock(&EXPECTED) { 20 } else { 100 });
        }
    });
}

pub fn put_back_own() {
    put_back_front(false);
    let mut all = lock(&CHANGED);
    let every: Vec<Win> = all.values().map(|c| c.win).collect();
    for win in every {
        put_back(&mut all, win);
    }
}

/// Whose the front is while a window of this program has it. Once a program is gone, Windows gives the front to any window.
fn front_record() -> PathBuf {
    STATE.join("front.json")
}
pub fn front_on_record(win: Win) -> Outcome<()> {
    let (pid, began) = process_of(win);
    write_json(&front_record(), &json!({ "window": win.0, "pid": pid, "began": began, "at": now_ms(), "helper": std::process::id() }))
        .map_err(|error| fail("INTERNAL", format!("The window in front could not be put on record ({error}), so nothing was done.")))
}
pub fn front_off_record() {
    let _ = std::fs::remove_file(front_record());
}
/// Whether a window of that helper's has the front
pub fn has_front(helper: u32) -> bool {
    Win::foreground().pid() == helper
}
/// Gives the user the front back when the helper that had it is gone, unless they have used the keyboard or mouse since. For one that
/// was seen with the front to the end, whatever they pressed went to it, so that says nothing.
pub fn put_back_front(had_it: bool) {
    let Some(from) = read_json(&front_record()) else { return };
    let helper = from["helper"].as_u64().unwrap_or(0) as u32;
    if helper != std::process::id() && sys::is_ours(helper) {
        return;
    }
    let untouched = i64::from(still_for()) >= now_ms() - from["at"].as_i64().unwrap_or(0);
    let Some(theirs) = Changed::read(&from).filter(|theirs| (had_it || untouched) && theirs.same_window()) else { return front_off_record() };
    let began = now_ms();
    while Win::foreground() != theirs.win && now_ms() - began < 2000 {
        give_front(theirs.win, Win::foreground());
        pause(5);
    }
    // It stays on record until it is seen
    if Win::foreground() == theirs.win {
        front_off_record();
        log_to("helper.log", "gave the user the front back from a helper that is gone");
    } else {
        log_to("helper.log", "the front could not be given back from a helper that is gone");
    }
}

/// Puts back windows whose helper is gone
pub fn put_back_left() {
    put_back_front(false);
    for entry in std::fs::read_dir(&*STATE).into_iter().flatten().flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("window-") || !name.ends_with(".json") {
            continue;
        }
        let Some(from) = read_json(&entry.path()) else { continue };
        let helper = from["helper"].as_u64().unwrap_or(0) as u32;
        if helper != std::process::id() && sys::is_ours(helper) {
            continue; // its helper is at work on it
        }
        match Changed::read(&from) {
            // Only the very window that was changed, and only while it is still out of sight or closed to input
            Some(was) if was.same_window() && (was.shut || style(was.win) & CLEAR == CLEAR) => {
                restore(&was);
                if (was.own || was.new) && was.lit.is_some() && style(was.win) & CLEAR == CLEAR {
                    // The user's, and still out of sight: it stays on record, and the watcher goes on until it is as it was or gone
                    log_to("helper.log", &format!("a window an earlier helper left changed could not be put back yet ({})", was.win.0));
                    lock(&CHANGED).insert(was.win.0, Changed { shut: false, told: true, until: now_ms() + 1000, ..was });
                    continue;
                }
                let _ = std::fs::remove_file(entry.path());
                log_to("helper.log", &format!("put back a window an earlier helper left changed ({})", was.win.0));
            }
            _ => drop(std::fs::remove_file(entry.path())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_extensions_own_title_is_taken_for_it() {
        assert!(agents_title("Easy Browser Use f9cbf642") && agents_title("Easy Browser Use f9cbf642 - Google Chrome"));
        for other in ["Easy Browser Use - Google Chrome", "Easy Browser Use releases - Google Chrome", "Easy Browser Use deadbeefs", "Easy Browser Use f9cbf642: notes", "Mail"] {
            assert!(!agents_title(other), "{other}");
        }
    }

    /// How many more changes of its extended style the window below does not take, as one whose program sets it back
    static REFUSES: AtomicU32 = AtomicU32::new(0);
    unsafe extern "system" fn stubborn(h: HWND, message: u32, w: WPARAM, l: LPARAM) -> LRESULT {
        unsafe {
            if message == WM_STYLECHANGING && w.0 as i32 == GWL_EXSTYLE.0 && REFUSES.load(Relaxed) > 0 {
                REFUSES.fetch_sub(1, Relaxed);
                (*(l.0 as *mut STYLESTRUCT)).styleNew |= CLEAR as u32;
            }
            DefWindowProcW(h, message, w, l)
        }
    }

    #[test]
    fn a_window_left_out_of_sight_stays_on_record_until_it_is_as_it_was_and_is_never_shown() {
        std::fs::create_dir_all(&*STATE).unwrap();
        let class = WNDCLASSW { lpfnWndProc: Some(stubborn), lpszClassName: w!("Chrome_WidgetWin_1"), ..Default::default() };
        let make = || unsafe {
            RegisterClassW(&class);
            Win::from(CreateWindowExW(WS_EX_APPWINDOW, w!("Chrome_WidgetWin_1"), w!("mine"), WS_OVERLAPPEDWINDOW, 0, 0, 200, 200, None, None, None, None).unwrap())
        };
        // As a helper that ended leaves it, of which this one's first try does not work
        let left = |win: Win| {
            let before = style(win);
            veil(win).unwrap();
            Changed { lit: Some(before), new: true, ..Changed::new(win) }.write().unwrap();
            REFUSES.store(1, Relaxed);
            put_back_left();
            assert!(record(win).exists() && lock(&CHANGED).contains_key(&win.0), "it stays on record");
            before
        };
        // Its program has it hidden all the while
        let win = make();
        let before = left(win);
        for _ in 0..3 {
            REFUSES.store(1, Relaxed);
            assert!(!put_back(&mut lock(&CHANGED), win) && record(win).exists());
        }
        let log = std::fs::read_to_string(STATE.join("helper.log")).unwrap();
        assert_eq!(log.matches("put back yet").count(), 1, "said once: {log}");
        assert!(put_back(&mut lock(&CHANGED), win));
        assert_eq!(style(win), before);
        assert!(!win.visible() && !record(win).exists() && !lock(&CHANGED).contains_key(&win.0));
        // One that closes meanwhile
        left(win);
        unsafe { DestroyWindow(win.h()) }.unwrap();
        assert!(put_back(&mut lock(&CHANGED), win));
        assert!(!record(win).exists() && !lock(&CHANGED).contains_key(&win.0));
        let _ = std::fs::remove_file(STATE.join("helper.log")); // other tests may use the folder now
        let _ = std::fs::remove_dir(&*STATE);
    }
}
