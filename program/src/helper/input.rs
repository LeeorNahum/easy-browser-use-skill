//! Finding the browser window a request names, and presses the page takes as a person's.
use super::{
    desktop::*,
    stage::{front_off_record, front_on_record, is_agents, shut_for, stand_in, stands_in},
    uia::Tree,
};
use crate::common::now_ms;
use serde_json::{Value, json};
use std::sync::{
    Mutex, MutexGuard, TryLockError,
    atomic::{AtomicBool, AtomicU8, Ordering::Relaxed},
};
use windows::{Win32::{
    Foundation::*,
    System::{
        SystemInformation::GetTickCount,
        Threading::{AttachThreadInput, GetCurrentThread, GetCurrentThreadId, SetThreadPriority, THREAD_PRIORITY_HIGHEST},
    },
    UI::{
        Accessibility::*,
        Input::KeyboardAndMouse::*,
        WindowsAndMessaging::*,
    },
}, core::w};

// ---------- the browser window a request names ----------

const SCALES: [f64; 8] = [1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5, 3.0];

/// The extension reports bounds in CSS pixels, and Windows in device pixels, so each common display scale is tried and a
/// window within a few pixels accepted
fn bounds_match(rect: [i32; 4], wanted: &[f64; 4]) -> bool {
    SCALES.iter().any(|scale| rect.iter().zip(wanted).all(|(have, want)| (f64::from(*have) - want * scale).abs() <= 12.0))
}
/// Whether a window is at the place the extension gives for it
pub fn at_bounds(win: Win, bounds: &Value) -> bool {
    let sides: Vec<f64> = ["left", "top", "width", "height"].iter().filter_map(|side| bounds[*side].as_f64()).collect();
    <[f64; 4]>::try_from(sides).is_ok_and(|sides| bounds_match(win.rect(), &sides))
}
/// A window title is the visible tab's title followed by " - Google Chrome" and sometimes a profile name
fn title_matches(window: &str, wanted: &str) -> bool {
    window == wanted || window.starts_with(&format!("{wanted} - "))
}

/// The browser window named by its id, or by the bounds, the visible tab's title and the tab titles the extension gives for
/// it. Every detail given must agree. None only when the request names no window and none is required.
pub fn find_browser(p: &Value, required: bool) -> Outcome<Option<Win>> {
    let window = &p["window"];
    let id = window.as_i64().or(window["id"].as_i64());
    // A window named by its id can be one kept out of sight for agents
    let mut hits = if id.is_some() { Win::all().into_iter().filter(|w| w.is_browser_frame()).collect() } else { Win::browsers() };
    let mut named = false;
    let mut keep = |test: &dyn Fn(&Win) -> bool| {
        named = true;
        hits.retain(test);
    };
    if let Some(id) = id {
        keep(&|w| w.0 == id as isize);
    } else if !window.is_null() && !window.is_object() {
        return Err(fail("INVALID_ARGUMENT", "A window id is a whole number"));
    }
    if let Some(title) = window["activeTabTitle"].as_str().filter(|t| !t.is_empty()) {
        keep(&|w| title_matches(&w.text(), title));
    }
    let bounds: Vec<f64> = ["left", "top", "width", "height"].iter().filter_map(|side| window[*side].as_f64()).collect();
    if let Ok(bounds) = <[f64; 4]>::try_from(bounds) {
        // A minimized window sits off screen, and its title and tabs already tell it apart
        keep(&|w| w.minimized() || bounds_match(w.rect(), &bounds));
    }
    // Windows alike in title and size are told apart by their tab strips, read only when the other details leave more than one
    let tabs: Vec<String> = window["tabs"].as_array().into_iter().flatten().map(|t| t.as_str().unwrap_or("").to_string()).collect();
    if !tabs.is_empty() && hits.len() > 1 {
        let mut same = Vec::new();
        for win in hits {
            match tab_titles(win) {
                // A tab strip names a tab by its title, sometimes with more after it, such as a state
                Ok(have) if have.len() == tabs.len() && have.iter().zip(&tabs).all(|(h, t)| h.starts_with(t)) => same.push(win),
                Err(error) if error.code == "EXPIRED" => return Err(error),
                _ => {}
            }
        }
        hits = same;
    }
    match hits[..] {
        [one] if named || required => Ok(Some(one)),
        _ if !named && !required => Ok(None),
        [] => {
            let all: Vec<Value> = Win::browsers().into_iter().map(Win::describe).collect();
            Err(fail("NO_WINDOW", if named { "No Chrome window matches every detail given. It may have closed or changed tabs." } else { "No Chrome window is open" }).with("windows", all))
        }
        _ => Err(fail("AMBIGUOUS", format!("{} Chrome windows match. Name one by id.", hits.len())).with("windows", hits.iter().map(|w| w.describe()).collect::<Vec<_>>())),
    }
}

/// The window's tab titles in tab-bar order. Chrome's tab strip sits inside its frame's containers, and only those are opened
/// on the way to it, so toolbars, the side panel and the page are never read.
fn tab_titles(win: Win) -> Outcome<Vec<String>> {
    bounded("Reading a window's tab strip", at_most(3000, "The window was not told apart by its tabs.")?, move || {
        let tree = Tree::new()?;
        let mut level = vec![tree.window(win)?];
        for _ in 0..8 {
            let mut next = Vec::new();
            for e in &level {
                for child in tree.children(e) {
                    let kind = child.kind();
                    if kind == UIA_TabControlTypeId {
                        return Ok(tree.all_of(&child, UIA_TabItemControlTypeId)?.iter().map(|t| t.name()).collect());
                    }
                    if next.len() < 40 && [UIA_PaneControlTypeId, UIA_GroupControlTypeId, UIA_CustomControlTypeId, UIA_WindowControlTypeId].contains(&kind) {
                        next.push(child);
                    }
                }
            }
            level = next;
        }
        Ok(vec![])
    })
}

// ---------- a window for the user ----------

/// Brings one of the user's windows to the front, for a step that needs them now. Windows refuses a program in the
/// background that merely asks, so there are three ways.
pub fn front(p: &Value) -> Outcome {
    let win = find_browser(p, true)?.unwrap_or_default();
    if win.hung() {
        return Err(fail("NOT_RESPONDING", format!("'{}' is not responding, so it was not brought forward", win.text())));
    }
    let there = move |limit: i64| {
        let end = now_ms() + limit;
        while Win::foreground() != win && now_ms() < end {
            pause(25);
        }
        Win::foreground() == win
    };
    bounded_act("Bringing a window forward", 4000, move || {
        if win.minimized() {
            let _ = unsafe { ShowWindow(win.h(), SW_RESTORE) };
        }
        if there(0) {
            return Ok(json!({ "front": true }));
        }
        let now = Win::foreground();
        let me = unsafe { GetCurrentThreadId() };
        // Joining the input of a window that stopped responding can stall, so it is skipped then
        let theirs = if now.is_none() || now.hung() { 0 } else { now.thread() };
        let alone = join_turn();
        unsafe {
            let joined = theirs != 0 && AttachThreadInput(me, theirs, true).as_bool();
            let _ = BringWindowToTop(win.h());
            let _ = SetForegroundWindow(win.h());
            if joined {
                let _ = AttachThreadInput(me, theirs, false);
            }
        }
        drop(alone);
        if there(600) {
            return Ok(json!({ "front": true }));
        }
        unsafe { SwitchToThisWindow(win.h(), true) };
        if there(800) {
            return Ok(json!({ "front": true }));
        }
        // Windows lets a window that is being restored come to the front where it refuses one that is merely asked to
        unsafe {
            let _ = ShowWindow(win.h(), SW_MINIMIZE);
            let _ = ShowWindow(win.h(), SW_RESTORE);
            let _ = SetForegroundWindow(win.h());
        }
        Ok(json!({ "front": there(1000) }))
    })
}

// ---------- a place on the page ----------

const PAGE_CLASS: &str = "Chrome_RenderWidgetHostHWND";

/// A point inside an element on the page, on screen and in CSS pixels of the viewport, placed from the rect the extension
/// gave: { x, y, width, height, devicePixelRatio, viewport }
#[derive(Clone, Debug)]
pub struct Place {
    pub x: i32,
    pub y: i32,
    pub css: (f64, f64),
    /// The element's edges on screen: left, top, right, bottom
    pub edges: [i32; 4],
    /// The page area on screen the point was placed in: left, top, width, height
    area: [i32; 4],
    /// Chrome's page window for the tab. Each tab's page has its own.
    page: Win,
}

/// The one visible page window of this size. Two of that size, as in a split view, leave which one shows the tab uncertain,
/// which stops the step.
fn page_window(browser: Win, width: i32, height: i32, slack: i32) -> Outcome<Option<Win>> {
    let hits: Vec<Win> = browser
        .children()
        .into_iter()
        .filter(|c| c.class() == PAGE_CLASS && c.visible())
        .filter(|c| {
            let [_, _, w, h] = c.rect();
            (w - width).abs() <= slack && (h - height).abs() <= slack
        })
        .collect();
    if hits.len() > 1 {
        return Err(fail("NOT_VISIBLE", format!("Chrome shows {} pages of this tab's size in the window, so which one is the tab is uncertain.", hits.len())));
    }
    Ok(hits.first().copied())
}

impl Place {
    /// The element's centre, or near its left edge for a text field, where a field's own buttons never sit
    pub fn of(target: &Value, browser: Win, near_left: bool) -> Outcome<Place> {
        let number = |v: &Value, key: &str| v[key].as_f64().ok_or_else(|| fail("INVALID_ARGUMENT", format!("The element's place needs {key}")));
        let (x, y) = (number(target, "x")?, number(target, "y")?);
        let (w, h) = (target["width"].as_f64().unwrap_or(0.0), target["height"].as_f64().unwrap_or(0.0));
        let ratio = target["devicePixelRatio"].as_f64().unwrap_or(1.0);
        let device = |css: f64| (css * ratio).round() as i32;
        let (width, height) = (device(number(&target["viewport"], "width")?), device(number(&target["viewport"], "height")?));
        // Chrome hides the page window while the browser window is covered and shows it again a moment after, so it is waited for
        let end = now_ms() + 1000.min(time_left());
        let slack = ((2.0 * ratio).ceil() as i32).max(3);
        let mut page = page_window(browser, width, height, slack)?;
        while page.is_none() && now_ms() < end {
            pause(50);
            page = page_window(browser, width, height, slack)?;
        }
        let Some(page) = page else {
            return Err(fail("NOT_VISIBLE", "Chrome's page window for this tab was not found on screen at the tab's size, so where the element is on screen is uncertain."));
        };
        let area = page.rect();
        let css = (x + if near_left { (w / 2.0).min(24.0) } else { w / 2.0 }, y + h / 2.0);
        let place = Place {
            x: area[0] + device(css.0),
            y: area[1] + device(css.1),
            css,
            edges: [area[0] + device(x), area[1] + device(y), area[0] + device(x + w), area[1] + device(y + h)],
            area,
            page,
        };
        if !place.inside() {
            return Err(fail("NOT_INTERACTABLE", "The element is outside the visible page. Scroll it into view first."));
        }
        Ok(place)
    }
    fn inside(&self) -> bool {
        self.x >= self.area[0] && self.y >= self.area[1] && self.x < self.area[0] + self.area[2] && self.y < self.area[1] + self.area[3]
    }
    pub fn page_as_measured(&self, browser: Win, when: &str, not_done: &str) -> Outcome<()> {
        let now = page_window(browser, self.area[2], self.area[3], 3)?;
        if now.map(|p| p.rect()[..2] == self.area[..2]) != Some(true) {
            return Err(fail("NOT_VISIBLE", format!("Chrome's page moved or was hidden {when}. {not_done}")));
        }
        if now != Some(self.page) {
            return Err(fail("NOT_VISIBLE", format!("Chrome showed another tab or a new page {when}. {not_done}")));
        }
        Ok(())
    }
}

// ---------- presses ----------

/// A click sent to the page's own window, which the page takes as a person's. Neither the pointer nor the focus moves. The
/// window is closed to other input for that moment, so the press cannot bring it forward.
pub fn post(p: &Value) -> Outcome {
    let not_done = "No click was sent.";
    let browser = find_browser(p, true)?.unwrap_or_default();
    let place = Place::of(&p["target"], browser, false)?;
    post_click(browser, &place, None, not_done)?;
    Ok(json!({ "clicked": true, "point": [place.x, place.y] }))
}

// Chrome brings a window forward on every press in its page (WebContentsViewAura::OnMouseEvent calls ActivateContents, which
// ends in SetForegroundWindow). Windows refuses that while another program has the front, and allows it while one of
// Chrome's own windows does. What the user types in that moment would go to the agent's page. So with the user in Chrome
// nothing is pressed until their hands are still, and then the front is given back the moment it moves.

/// How long the mouse and the keyboard have to be still before a press
const STILL_MS: u32 = 700;

pub fn still_for() -> u32 {
    let mut last = LASTINPUTINFO { cbSize: size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    if !unsafe { GetLastInputInfo(&mut last) }.as_bool() {
        return u32::MAX;
    }
    unsafe { GetTickCount() }.wrapping_sub(last.dwTime)
}
/// Whether the user is in another of Chrome's windows
pub fn user_in_chrome(pressed: Win) -> bool {
    let front = Win::foreground();
    front != pressed && !front.is_none() && front.pid() == pressed.pid()
}
/// Refuses a press while the user types or moves the mouse in Chrome. The server asks again, so other requests go on meanwhile.
fn user_still(pressed: Win, not_done: &str) -> Outcome<()> {
    if user_in_chrome(pressed) && still_for() < STILL_MS { Err(fail("USER_BUSY", format!("The user was typing or moving the mouse in Chrome. {not_done}"))) } else { Ok(()) }
}

/// Held while a thread of this program shares the input of others, so that two such threads never tie together what is apart
static JOINING: Mutex<()> = Mutex::new(());
/// Waits for the turn to share input. Whoever has it may be handing the front to or from a window of the thread that waits here, and
/// Windows then waits for that thread's answer, so it goes on answering.
pub fn join_turn() -> MutexGuard<'static, ()> {
    loop {
        match JOINING.try_lock() {
            Ok(turn) => return turn,
            Err(TryLockError::Poisoned(turn)) => return turn.into_inner(),
            Err(TryLockError::WouldBlock) => {
                let _ = unsafe { PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE | PM_QS_SENDMESSAGE) };
                pause(1);
            }
        }
    }
}

/// Puts a window in front in place of the one Chrome just raised. This thread joins the input of both for that, which Windows
/// takes as the window in front handing it over.
pub fn give_front(front: Win, raised: Win) {
    give_front_with(front, raised, VIRTUAL_KEY(0));
}
/// The same for a user who has just pressed a key, which Windows does not always count as held yet
fn give_front_with(front: Win, raised: Win, pressed: VIRTUAL_KEY) {
    let _alone = join_turn();
    let now = Win::foreground();
    if now == front || now != raised && !now.is_none() {
        return; // it moved on while this waited
    }
    let me = unsafe { GetCurrentThreadId() };
    let others: Vec<u32> = [raised.thread(), front.thread()].into_iter().filter(|t| *t != 0 && *t != me).collect();
    unsafe {
        let joined: Vec<u32> = others.into_iter().filter(|t| AttachThreadInput(me, *t, true).as_bool()).collect();
        // Joining forgets which keys are held, and what the user presses next with Control would come without it
        let hold_keys = || {
            let mut keys = [0u8; 256];
            if !joined.is_empty() && GetKeyboardState(&mut keys).is_ok() {
                for key in [VK_SHIFT, VK_LSHIFT, VK_RSHIFT, VK_CONTROL, VK_LCONTROL, VK_RCONTROL, VK_MENU, VK_LMENU, VK_RMENU, VK_LWIN, VK_RWIN] {
                    let held = if key == pressed || GetAsyncKeyState(i32::from(key.0)) < 0 { 0x80 } else { 0 };
                    keys[key.0 as usize] = keys[key.0 as usize] & 1 | held;
                }
                let _ = SetKeyboardState(&keys);
            }
        };
        hold_keys();
        let _ = SetForegroundWindow(front.h());
        if Win::foreground() != front {
            let _ = BringWindowToTop(front.h());
        }
        if Win::foreground() != front {
            SwitchToThisWindow(front.h(), true);
        }
        hold_keys();
        for thread in joined {
            let _ = AttachThreadInput(me, thread, false);
        }
    }
}

/// How long this program's window may have the front before the step has done what it is for
const HOLD_MS: u128 = 3000;
/// And how long at most, for what follows
const HOLD_AFTER_MS: u128 = 5000;

/// How a step stands for which this program's window has the front. It leaves the first of these once, for good.
static STATE: AtomicU8 = AtomicU8::new(WORKING);
const WORKING: u8 = 0;
/// The user is back, so nothing more is pressed
const BACK: u8 = 1;
/// The time is up, and nothing more is pressed either
const SLOW: u8 = 2;
/// It has done the one thing it was for, so what it says from here on is what counts, whoever comes back
const ACTED: u8 = 3;
/// The step needs the front no longer
static LET_GO: AtomicBool = AtomicBool::new(false);
fn leave_for(state: u8) {
    let _ = STATE.compare_exchange(WORKING, state, Relaxed, Relaxed);
}
/// Right before the one thing a step is for. From here on nobody takes it back.
pub fn acts(not_done: &str) -> Outcome<()> {
    leave_for(ACTED);
    undisturbed(not_done)
}
pub fn let_go() {
    LET_GO.store(true, Relaxed);
}
pub fn undisturbed(not_done: &str) -> Outcome<()> {
    ended(STATE.load(Relaxed), not_done).map_or(Ok(()), Err)
}
fn ended(state: u8, not_done: &str) -> Option<Failure> {
    match state {
        BACK => Some(fail("USER_BUSY", format!("The user came back to Chrome in the middle of it. {not_done}"))),
        SLOW => Some(fail("CHROME_SLOW", not_done)),
        _ => None,
    }
}
/// What a step says that was ended. The server asks again after a USER_BUSY, so never once the step has acted.
fn outcome<T>(result: Outcome<T>, state: u8, not_done: &str) -> Outcome<T> {
    result.map_err(|error| if error.data["outcomeUnknown"] == true { error } else { ended(state, not_done).unwrap_or(error) })
}

const MODIFIERS: [VIRTUAL_KEY; 5] = [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN];
fn held(key: u16) -> bool {
    unsafe { GetAsyncKeyState(i32::from(key)) < 0 }
}
/// The control the user types in, while their window has the front
fn typed_in(front: Win) -> Option<Win> {
    let mut state = GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    let known = unsafe { GetGUIThreadInfo(front.thread(), &mut state) }.is_ok();
    Some(Win::from(state.hwndFocus)).filter(|win| known && !win.is_none() && Win::foreground() == front)
}

/// The same a moment after they got the front back, which Chrome answers by giving the control its focus
fn back_at(front: Win) -> Option<Win> {
    let began = std::time::Instant::now();
    loop {
        let found = typed_in(front);
        if found.is_some() || began.elapsed().as_millis() > 100 {
            return found;
        }
        pause(1);
    }
}

/// The user's window with the control they type in, once their hands are still and off every key
pub fn user_ready(browser: Win, not_done: &str) -> Outcome<(Win, Win)> {
    user_still(browser, not_done)?;
    let front = Win::foreground();
    let focus = typed_in(front).ok_or_else(|| fail("USER_BUSY", format!("The user's Chrome window is not ready for their typing right now. {not_done}")))?;
    // A key can be down for long without a sign of it. What they press next would come here without it.
    if (1..255).any(held) {
        return Err(fail("USER_BUSY", format!("The user is holding a key or a mouse button. {not_done}")));
    }
    Ok((front, focus))
}

/// Runs a step for which Chrome has to take the agents' page for the active one, such as the list of saved logins, while the user is
/// in another of Chrome's windows. Those share one thread, which has one active window, so a window of this program that nobody sees
/// has the front meanwhile. It begins only when the user's hands are still. What they type after all comes here and never to the
/// agent's page: they get the front back at once, and the step is asked for again once they pause.
/// Nothing in the step may wait for the page, since the user's window is without the front meanwhile.
/// seen is where the user was before the page was asked. From anywhere else nothing is taken.
pub fn standing_in<T>(browser: Win, seen: (Win, Win), not_done: &str, run: impl FnOnce() -> Outcome<T>) -> Outcome<T> {
    let (front, focus) = user_ready(browser, not_done)?;
    if (front, focus) != seen || !user_in_chrome(browser) {
        return Err(fail("USER_BUSY", format!("The user went to another window meanwhile. {not_done}")));
    }
    front_on_record(front)?;
    STATE.store(WORKING, Relaxed);
    LET_GO.store(false, Relaxed);
    let (made, ready) = std::sync::mpsc::channel();
    let (done, over) = std::sync::mpsc::channel::<()>();
    let stand = std::thread::spawn(move || unsafe {
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        let look = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW;
        let win = CreateWindowExW(look, w!("Static"), w!(""), WS_POPUP | WS_VISIBLE, 0, 0, 1, 1, None, None, None, None).map(Win::from).unwrap_or_default();
        let _ = SetLayeredWindowAttributes(win.h(), COLORREF(0), 0, LWA_ALPHA);
        let began = std::time::Instant::now();
        // Whether the front is neither here nor with an agents' window
        let elsewhere = |now: Win| !now.is_none() && now != win && !is_agents(now.root());
        // The user gets the front, unless they are somewhere else already, where they stay
        let give_back = |pressed: VIRTUAL_KEY| {
            stand_in(Win(0));
            let asked = std::time::Instant::now();
            while !elsewhere(Win::foreground()) && asked.elapsed().as_millis() < 300 {
                give_front_with(front, Win::foreground(), pressed);
                pause(1);
            }
            // Left on record until it is seen, so that whoever comes after can still do it
            if elsewhere(Win::foreground()) { front_off_record() } else { crate::common::log_to("helper.log", "the front could not be given back after a saved login") }
        };
        stand_in(win);
        give_front(win, front);
        let mut standing = true;
        let retire = |standing: &mut bool, pressed: VIRTUAL_KEY| {
            if std::mem::take(standing) {
                give_back(pressed);
            }
        };
        // A plain key goes on to where the user types, once they have the front again and it is still the same place. Where that is not
        // certain, as with a key held for a combination or an input method that writes by itself, it is let go: a lost key is better
        // than a wrong one. It is kept nowhere.
        let pass_on = |standing: &mut bool| {
            let mut message = MSG::default();
            while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                if !(WM_KEYFIRST..=WM_KEYLAST).contains(&message.message) {
                    DispatchMessageW(&message);
                    continue;
                }
                let key = VIRTUAL_KEY(message.wParam.0 as u16);
                leave_for(BACK);
                retire(standing, if [WM_KEYDOWN, WM_SYSKEYDOWN].contains(&message.message) { key } else { VIRTUAL_KEY(0) });
                let combined = MODIFIERS.contains(&key) || MODIFIERS.iter().any(|m| held(m.0));
                if [WM_KEYDOWN, WM_KEYUP].contains(&message.message) && !combined && key != VK_PROCESSKEY && back_at(front) == Some(focus) {
                    let _ = PostMessageW(Some(focus.h()), message.message, message.wParam, message.lParam);
                }
            }
        };
        // Without the front Chrome would not show its list, and the user's keys are theirs already
        if Win::foreground() != win {
            leave_for(BACK);
            retire(&mut standing, VIRTUAL_KEY(0));
        }
        let _ = made.send(());
        while over.try_recv() == Err(std::sync::mpsc::TryRecvError::Empty) {
            pass_on(&mut standing);
            if standing && elsewhere(Win::foreground()) {
                leave_for(BACK);
                retire(&mut standing, VIRTUAL_KEY(0));
            }
            if standing && began.elapsed().as_millis() > HOLD_MS {
                leave_for(SLOW);
            }
            if LET_GO.load(Relaxed) || STATE.load(Relaxed) == SLOW || began.elapsed().as_millis() > HOLD_AFTER_MS {
                retire(&mut standing, VIRTUAL_KEY(0));
            }
            pause(1);
        }
        // The front goes first, so that no key comes here any more, and then what came until then goes on
        retire(&mut standing, VIRTUAL_KEY(0));
        pass_on(&mut standing);
        let _ = DestroyWindow(win.h());
    });
    let _ = ready.recv();
    let result = run();
    let state = STATE.load(Relaxed);
    drop(done);
    let _ = stand.join();
    STATE.store(WORKING, Relaxed);
    outcome(result, state, not_done)
}

/// Gives the front back the moment it moves, for as long as the press can still have that effect
fn keep_front(front: Win, pressed: Win) {
    if front.is_none() {
        return;
    }
    let stands = front == stands_in();
    let (ready, started) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST) };
        let _ = ready.send(());
        let began = std::time::Instant::now();
        // The press lands within the first moments. The later look is for a page that takes its time.
        while began.elapsed().as_millis() < 1500 && !(stands && stands_in().is_none()) && pressed.exists() && front.exists() {
            if Win::foreground() == pressed {
                give_front(front, pressed);
            }
            if began.elapsed().as_millis() < 400 { std::thread::yield_now() } else { pause(1) }
        }
    });
    let _ = started.recv();
}

/// Whether the user was typing or using the mouse in Chrome the whole time, so that a key of theirs can have been missed
/// agreed is the window's title as the page said yes to this press, when it was asked before
pub fn post_click(browser: Win, place: &Place, agreed: Option<&str>, not_done: &str) -> Outcome<()> {
    user_still(browser, not_done)?;
    let title = agreed.map_or_else(|| browser.text(), String::from);
    if agreed.is_none() {
        confirm(place.css.0, place.css.1, not_done)?;
    }
    user_still(browser, not_done)?;
    before(not_done)?;
    if browser.text() != title {
        return Err(fail("NOT_VISIBLE", format!("Another tab came to the front while the page was checked. {not_done}")));
    }
    place.page_as_measured(browser, "while the page was checked", not_done)?;
    let front = Win::foreground();
    let at = LPARAM((((place.y - place.area[1]) as isize) << 16) | ((place.x - place.area[0]) as isize & 0xffff));
    let send = |message: u32, buttons: usize| unsafe { PostMessageW(Some(place.page.h()), message, WPARAM(buttons), at) };
    let press = || {
        send(WM_MOUSEMOVE, 0)?;
        pause(40);
        // The page can change under a pointer that arrives
        before(not_done)?;
        place.page_as_measured(browser, "as the pointer arrived", not_done)?;
        if browser.text() != title {
            return Err(fail("NOT_VISIBLE", format!("Another tab came to the front as the pointer arrived. {not_done}")));
        }
        pressing();
        send(WM_LBUTTONDOWN, 1)?;
        pause(30);
        send(WM_LBUTTONUP, 0)?;
        pause(120);
        Ok(())
    };
    // The user's own window in front stays open to their input
    if browser == front {
        press()?;
    } else {
        keep_front(front, browser);
        shut_for(browser, press)?;
    }
    Ok(())
}

/// The down arrow, sent to the page's own window like a press. In a field Chrome can fill it opens the list of what it offers.
/// Unlike a press it brings nothing forward.
pub fn post_down(browser: Win, place: &Place, agreed: Option<&str>, not_done: &str) -> Outcome<()> {
    before(not_done)?;
    place.page_as_measured(browser, "before the key", not_done)?;
    if agreed.is_none() {
        confirm(place.css.0, place.css.1, not_done)?;
    }
    undisturbed(not_done)?;
    let key = |message: u32, flags: isize| unsafe { PostMessageW(Some(place.page.h()), message, WPARAM(VK_DOWN.0 as usize), LPARAM(1 | (0x50 << 16) | (1 << 24) | flags)) };
    key(WM_KEYDOWN, 0)?;
    pause(20);
    Ok(key(WM_KEYUP, 0xC000_0000)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_that_has_acted_keeps_its_answer_when_the_user_comes_back() {
        let asked = || Err::<(), _>(fail("USER_ONLY_PROMPT", "Windows asks").with("picked", "ada@example.com"));
        let code = |r: Outcome<()>| r.map_or_else(|e| e.code, |()| "ok".into());
        assert_eq!(code(outcome(asked(), ACTED, "")), "USER_ONLY_PROMPT");
        assert_eq!(code(outcome(asked(), WORKING, "")), "USER_ONLY_PROMPT");
        assert_eq!(code(outcome(Err(fail("NO_LOGIN_LIST", "")), BACK, "")), "USER_BUSY");
        assert_eq!(code(outcome(Err(fail("NO_LOGIN_LIST", "")), SLOW, "")), "CHROME_SLOW");
        assert_eq!(code(outcome(Err(fail("TIMEOUT", "").with("outcomeUnknown", true)), BACK, "")), "TIMEOUT");
        assert_eq!(code(outcome(Ok(()), BACK, "")), "ok");
    }
}
