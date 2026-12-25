//! The extension, through the native host: requests to it and their deadlines, its events, the files it sends, and the watches
//! it runs.
use super::{tools::{merge, pick}, *};
use crate::{chrome, files, render::extension_elsewhere, sys};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use std::{fs, io::Write, path::PathBuf};

/// How long before the server stops waiting for a request the extension stops starting steps for it, so a step it starts
/// in time is answered while the caller still listens
const ANSWER_MS: i64 = 2000;
/// How long Chrome may still take to carry out a step the extension started just before a request's deadline, once the
/// connection that carried the request has closed and no answer can come
const SETTLE_MS: i64 = 2000;
/// 512 KB once base64, under Chrome's 1 MB limit for host to extension messages
const CHUNK_BYTES: usize = 384 * 1024;

/// Requests that only look, or prepare a step without beginning it. Every other one counts as begun from the moment it is sent, so a call
/// that ends in the middle of one never says that nothing was started, also when it goes on by itself, as fetching a file does.
const BEGINS_NOTHING: [&str; 18] = [
    "tabs.list", "tabs.marks", "page.read", "page.find", "page.rect", "page.hit", "page.observe", "login.prepare", "upload.check", "stage.take", "stage.new", "stage.show", "stage.release",
    "watch.list", "watch.wait", "watch.stop", "extension.info", "page.screenshot",
];

/// One profile's extension
pub struct Ext {
    pub conn: Rc<Conn>,
    pub hello: RefCell<Value>,
    pub since: i64,
    pub profile: RefCell<Profile>,
    /// Its tabs, as last heard
    pub tabs: RefCell<HashSet<i64>>,
    /// Its working and shown tabs as it last heard them
    pub told: RefCell<Value>,
    watches_compared: Cell<bool>,
    comparing: Cell<bool>,
}
impl Ext {
    pub fn new(conn: Rc<Conn>, hello: Value, profile: Profile) -> Ext {
        Ext { conn, hello: RefCell::new(hello), since: now_ms(), profile: RefCell::new(profile), tabs: RefCell::default(), told: RefCell::default(), watches_compared: Cell::new(false), comparing: Cell::new(false) }
    }
}

/// A file arriving from the extension in chunks
pub struct Transfer {
    pub id: String,
    pub file: PathBuf,
    out: RefCell<Option<fs::File>>,
    seq: Cell<u64>,
    pub bytes: Cell<u64>,
    pub name: RefCell<Option<String>>,
    pub mime: RefCell<Option<String>>,
    /// A file the page built during an ordinary click, which goes to Downloads by itself
    auto: bool,
}

impl Server {
    pub fn on_extension_message(&self, conn: &Rc<Conn>, message: Value) {
        let profile = self.exts.borrow().iter().find(|e| e.conn.id == conn.id).map(|e| e.profile.borrow().clone());
        match message["type"].as_str().unwrap_or("") {
            "hello" => self.extension_hello(conn, message),
            "response" => {
                let id = message["id"].as_str().unwrap_or("");
                self.outstanding.borrow_mut().remove(id);
                let caller = self.asked.borrow_mut().remove(id);
                if let Some((_, caller)) = caller {
                    let error = &message["error"];
                    let _ = caller.send(if message["ok"] == true {
                        Ok(message["result"].clone())
                    } else {
                        Err(ToolError::new(error["code"].as_str().unwrap_or("INTERNAL"), error["message"].as_str().unwrap_or("")).with(error["data"].clone()))
                    });
                }
            }
            "event" if profile.is_some() => self.within_now(profile.unwrap(), || self.on_extension_event(message["event"].as_str().unwrap_or(""), &message["data"])),
            "request" if profile.is_some() => {
                let mut answer = match self.on_extension_request(message["op"].as_str().unwrap_or(""), &message["params"]) {
                    Ok(()) => json!({ "ok": true, "result": {} }),
                    Err((code, why)) => json!({ "ok": false, "error": { "code": code, "message": why } }),
                };
                answer["type"] = json!("response");
                answer["id"] = message["id"].clone();
                conn.send(&answer);
            }
            _ => {}
        }
    }

    /// After an update that stopped partway, the files are right again and Chrome may still run the old ones: the
    /// extension reloads once, when nothing is under way
    pub async fn heal(&self, ext: &Ext) {
        if ext.hello.borrow()["build"] == BUILD.as_str() {
            if *IS_INSTALLED {
                install::clean_extension();
            }
            // Seen finished: the new version runs, and so does its extension in the profile agents work in
            let chosen = self.profile.borrow().as_ref().is_none_or(|p| p.is(&ext.profile.borrow()));
            if chosen && self.healing.take() {
                install::finish_stopped();
            }
            return;
        }
        if self.reloads_left(ext) == 0 || install::write_extension().is_err() || !self.until(30_000, || self.is_idle()).await {
            return; // the next sweep tries again
        }
        // Another connection may have come while the work under way ended
        let left = self.reloads_left(ext);
        if left == 0 || !self.ext().is_some_and(|now| std::ptr::eq(&*now, ext)) {
            return;
        }
        let id = ext.profile.borrow().id.clone();
        if let Some(all) = self.reloads.borrow_mut().as_mut() {
            all.insert(id, left - 1);
        }
        log!("reloading the extension to finish an update that stopped");
        if let Err(error) = self.send("extension.reload", json!({}), 5000).await {
            log!("the extension did not reload: {}", error.detail);
        }
    }

    /// How many more times a profile's extension is asked to reload after an update that stopped partway
    fn reloads_left(&self, ext: &Ext) -> u32 {
        self.reloads.borrow().as_ref().map_or(0, |all| all.get(&ext.profile.borrow().id).copied().unwrap_or(3))
    }

    // ---------- requests ----------

    /// Nothing goes to Chrome once the call's time is up, and no answer is waited for past it
    pub async fn ask(&self, op: &str, params: Value, limit: i64) -> Answer {
        self.ensure_extension().await?;
        let limit = limit.min(ms_left());
        if limit <= 0 {
            return Err(ToolError::new("EXPIRED", "Its next step in Chrome was not started."));
        }
        self.send(op, params, limit).await
    }

    /// A request to the extension as it is connected now, never launching Chrome or waiting for it. Its deadline comes a
    /// moment before this server stops waiting, and the extension starts nothing in Chrome or a page from then on. The
    /// request counts as under way until `outstanding` lets it go, even when its caller stopped waiting.
    pub async fn send(&self, op: &str, params: Value, limit: i64) -> Answer {
        let gone = || ToolError::new("EXTENSION_NOT_CONNECTED", "The extension is not connected.");
        let Some(ext) = self.ext() else { return Err(gone()) };
        let tab = params["id"].as_i64();
        let id = format!("r{}-{}", self.generation, self.next_request.replace(self.next_request.get() + 1));
        let deadline = now_ms() + limit - ANSWER_MS.min(limit / 4);
        let (caller, answer) = oneshot::channel();
        self.asked.borrow_mut().insert(id.clone(), (ext.conn.id, caller));
        if !ext.conn.send(&json!({ "type": "request", "id": id, "op": op, "params": params, "deadline": deadline })) {
            self.asked.borrow_mut().remove(&id);
            return Err(gone());
        }
        self.outstanding.borrow_mut().insert(id.clone(), (ext.conn.id, deadline));
        let first = tools::nothing_done();
        if !BEGINS_NOTHING.contains(&op) {
            tools::acted();
        }
        if ["page.act", "page.observe", "page.script", "upload.set", "download.click", "login.prepare", "tabs.navigate"].contains(&op)
            && let (Some(tab), Some(call)) = (tab, tools::this_call())
        {
            self.last_act.borrow_mut().insert(tab, call);
        }
        match timeout(ms(limit), answer).await {
            Ok(answer) => {
                let answer = answer.unwrap_or_else(|_| Err(gone()));
                if let Ok(listed) = answer.as_ref()
                    && op == "tabs.list"
                {
                    let windows = listed["windows"].as_array().into_iter().flatten();
                    *ext.tabs.borrow_mut() = windows.flat_map(|w| w["tabs"].as_array().into_iter().flatten()).filter_map(|t| t["id"].as_i64()).collect();
                    // A popup whose closing nobody heard of. One that is seconds old may be missing from an answer under way.
                    let (here, tabs) = (ext.profile.borrow().id.clone(), ext.tabs.borrow());
                    self.popups.borrow_mut().retain(|tab, p| p.profile != here || p.closed.is_some() || now_ms() - p.used < 5000 || tabs.contains(tab));
                }
                // The extension says EXPIRED only of a step that never began and never will, and NOT_A_LINK before it fetches anything
                let never = |error: &ToolError| ["EXPIRED", "NOT_A_LINK", tools::PAGE_HANGS].contains(&error.code.as_str()) && error.data["part"] != true;
                if first && answer.as_ref().is_err_and(never) {
                    tools::nothing_after_all();
                }
                answer
            }
            Err(_) => {
                self.asked.borrow_mut().remove(&id);
                log!("Chrome did not finish {op} within {} s", (limit + 500) / 1000);
                Err(ToolError::new("TIMEOUT", format!("Chrome did not answer within {} s.", (limit + 500) / 1000)))
            }
        }
    }

    /// Whether the extension may still change something for a request this server sent, answered or not by its caller
    pub fn extension_busy(&self) -> bool {
        let connected: Vec<u64> = self.exts.borrow().iter().map(|e| e.conn.id).collect();
        self.outstanding.borrow_mut().retain(|_, (conn, deadline)| connected.contains(conn) || now_ms() < *deadline + SETTLE_MS);
        !self.outstanding.borrow().is_empty()
    }

    // ---------- events and watches ----------

    fn on_extension_event(&self, event: &str, data: &Value) {
        match event {
            "tab.removed" => {
                let tab = data["tab"].as_i64().or(data["id"].as_i64()).unwrap_or(-1);
                self.dialogs.tab_gone(tab);
                if let Some(ext) = self.ext() {
                    ext.tabs.borrow_mut().remove(&tab);
                }
                self.popup_closed(tab);
                self.stage_turns.borrow_mut().remove(&tab);
                self.acting.borrow_mut().retain(|(t, _)| *t != tab);
                self.last_act.borrow_mut().remove(&tab);
                let drawn = self.stages.borrow_mut().remove(&tab);
                if let Some(stage) = drawn {
                    self.tab_left(tab, &stage);
                }
                let owned = self.book.borrow_mut().owners.remove(&tab).is_some();
                if owned {
                    self.save();
                }
            }
            // A tab an agent asked for, before its page loads
            "tab.opened" => {
                let asked = self.asked_open.borrow_mut().remove(data["open"].as_str().unwrap_or(""));
                if let (Some((session, shown)), Some(tab)) = (asked, data["tab"].as_i64()) {
                    self.opened(&session, tab, shown);
                }
            }
            // The extension decides whose a new tab is, in doubt the user's, and nothing here decides it again
            "tab.created" | "tab.source" => {
                if let (Some(ext), Some(tab)) = (self.ext(), data["tab"].as_i64()) {
                    ext.tabs.borrow_mut().insert(tab);
                }
                let agents = data["agent"] == true;
                // The extension's own windows stay out of sight
                let own = |url: &str| url.starts_with("chrome-extension://") && url.contains("/stage.html");
                let stage = data["url"].as_str().is_some_and(own) || data["windowId"].as_i64().is_some_and(|w| self.stage_windows.borrow().contains(&w));
                if data["popup"].is_boolean() && data["bounds"].is_object() && !stage {
                    self.new_window(data.clone(), agents && data["popup"] == true);
                }
                // It goes to the agent that acts or acted last on the page that opened it, or else to that page's own
                let opener = data["openerTabId"].as_i64().filter(|_| agents).unwrap_or(-1);
                if let Some(popup) = data["tab"].as_i64().filter(|_| agents && data["popup"] == true) {
                    self.popup_opened(popup, opener);
                }
                let last = self.acting.borrow().iter().find(|(tab, _)| *tab == opener).map(|(_, session)| session.clone());
                let session = last.or_else(|| self.book.borrow().owners.get(&opener).map(|o| o.session.clone()));
                if let Some(session) = session {
                    self.adopt_as(&session, &json!([{ "id": data["tab"], "outside": data["outside"] }]), true);
                }
            }
            // A watch that fired keeps its tab no longer
            "watch.fired" => {
                let news = self.book.borrow_mut().watches.get_mut(data["watch"].as_str().unwrap_or("")).is_some_and(|watch| !std::mem::replace(&mut watch.fired, true));
                if news {
                    self.save();
                }
            }
            "download.changed" => {
                if let Some(id) = data["id"].as_i64() {
                    self.download_told((self.profile_id(), id), data);
                }
            }
            "userscripts.changed" => {
                if let Some(ext) = self.ext() {
                    ext.hello.borrow_mut()["userScripts"] = data["on"].clone();
                }
            }
            _ => {}
        }
    }

    /// Keeps what Chrome says of a download. A new one starts afresh, whatever had its number before.
    fn download_told(&self, key: DownloadKey, data: &Value) {
        let mut all = self.downloads.borrow_mut();
        if data["created"] == true {
            all.remove(&key);
            self.claimed.borrow_mut().remove(&key);
        }
        let next = all.values().map(|d| d.nth).max().unwrap_or(0) + 1;
        let known = all.entry(key).or_insert(Download { nth: next, told: json!({}) });
        known.told = merge(known.told.take(), data.clone());
        if all.len() > 200
            && let Some(oldest) = all.iter().min_by_key(|(_, d)| d.nth).map(|(key, _)| key.clone())
        {
            all.remove(&oldest);
        }
    }

    /// Tells the helper whose a new Chrome window is. It keeps each one out of sight until then: a popup an agent's page opened
    /// stays so, and any other shows at once. On a busy computer the helper can have taken a popup for the user's by then, or
    /// several windows are at one place, so this goes on until the window is found or gone.
    fn new_window(&self, data: Value, agents: bool) {
        let (Some(id), Some(tab)) = (data["windowId"].as_i64(), data["tab"].as_i64()) else { return };
        let me = self.rc();
        self.spawn_here(async move {
            let op = if agents { "window.claim" } else { "window.free" };
            let (began, mut which, mut wait) = (now_ms(), json!({ "bounds": data["bounds"] }), 50);
            while me.helper.running() {
                match with_deadline(now_ms() + 10_000, me.helper.request(op, which.clone(), 2000, None)).await {
                    Ok(_) if !agents => return,
                    Ok(claimed) => {
                        me.dialogs.drawn(claimed["id"].as_i64(), Some(id));
                        if now_ms() - began > 300 {
                            log!("the popup in window {id} went out of sight {} ms after Chrome named it", now_ms() - began);
                        }
                        return;
                    }
                    // The user's shows by itself soon, whatever is said here
                    Err(_) if !agents && now_ms() - began > 5000 => return,
                    Err(error) if wait == 50 => log!("{op} for window {id}: {}", error.detail),
                    Err(_) => {}
                }
                sleep(ms(wait)).await;
                wait = (wait * 2).min(1000);
                // A step in the popup has drawn it by now, or it was shown to the user
                if agents && (me.dialogs.native_window(id).is_some() || !me.is_working(tab)) {
                    return;
                }
                which = match me.place_in_order(id).await {
                    Ok(Some(place)) => place,
                    Ok(None) => return, // it is gone
                    Err(_) => continue,
                };
            }
        });
    }

    /// Where a window is, how many of Chrome's are right there, and which of them it is in the order Chrome made them, which its ids
    /// follow. None when it is gone.
    async fn place_in_order(&self, id: i64) -> Result<Option<Value>, ToolError> {
        let all = self.all_windows(10_000).await?;
        let Some(window) = all.iter().find(|w| w["id"] == id) else { return Ok(None) };
        let at = |w: &Value| ["left", "top", "width", "height"].map(|side| w[side].as_f64().unwrap_or(f64::NAN));
        let near = |w: &&Value| w["state"] != "minimized" && at(w).iter().zip(at(window)).all(|(a, b)| (a - b).abs() <= 2.0);
        let mut there: Vec<i64> = all.iter().filter(near).filter_map(|w| w["id"].as_i64()).collect();
        there.sort_unstable();
        Ok(Some(json!({ "bounds": pick(window, &["left", "top", "width", "height"]), "of": there.len(), "nth": there.iter().position(|w| *w == id) })))
    }
    /// The helper's name for an agent's popup, found again when the server or the helper is a new one
    pub async fn popup_window(&self, id: i64) -> Result<i64, ToolError> {
        if let Some(native) = self.dialogs.native_window(id).filter(|_| self.dialogs.helper_knows(self.helper.pid())) {
            return Ok(native);
        }
        let gone = || ToolError::new("NO_WINDOW", "The popup's window is gone.");
        let place = self.place_in_order(id).await?.ok_or_else(gone)?;
        let native = self.helper.request("window.which", place, 3000, None).await?["id"].as_i64().ok_or_else(gone)?;
        self.dialogs.drawn(Some(native), Some(id));
        Ok(native)
    }

    /// Ends a watch in the profile it runs in
    pub fn stop_watch(&self, watch: String, profile: &str) {
        let (me, stop) = (self.rc(), json!({ "watch": watch }));
        let Some(place) = self.ext_of(profile).map(|e| e.profile.borrow().clone()) else { return };
        self.within_now(place, || {
            self.spawn_here(async move {
                let _ = me.send("watch.stop", stop, 5000).await;
            });
        });
    }

    /// Once per connection the server compares its watch records with the watches the extension still runs, and tries again
    /// with each sweep until that succeeds. Chrome empties them when the extension reloads or updates, and a watch that
    /// fired while the connection was down told nobody. A lost watch stops keeping its tab, and the agent that
    /// continues it hears it is gone. Records made after the question was asked are left alone, since the answer
    /// cannot know them.
    pub async fn reconcile_watches(&self) -> Result<(), ToolError> {
        let Some(ext) = self.ext() else { return Ok(()) };
        if ext.watches_compared.get() || ext.comparing.get() {
            return Ok(());
        }
        let profile = self.profile_id();
        let asked: Vec<String> = self.book.borrow().watches.iter().filter(|(_, w)| w.profile == profile).map(|(id, _)| id.clone()).collect();
        if asked.is_empty() {
            ext.watches_compared.set(true);
            return Ok(());
        }
        ext.comparing.set(true);
        let answer = self.send("watch.list", json!({}), 10_000).await;
        ext.comparing.set(false);
        let answer = answer?;
        if !self.ext().is_some_and(|e| Rc::ptr_eq(&e, &ext)) {
            return Ok(()); // another connection took over and asks again
        }
        ext.watches_compared.set(true);
        let live: HashMap<&str, bool> = answer["watches"].as_array().into_iter().flatten().filter_map(|w| Some((w["watch"].as_str()?, w["fired"] == true))).collect();
        let mut ended = false;
        for id in asked {
            let mut book = self.book.borrow_mut();
            let Some(record) = book.watches.get_mut(&id) else { continue };
            // Gone, or fired with nobody told: either way the watch no longer runs
            match live.get(id.as_str()) {
                Some(fired) if record.fired || !fired => continue,
                Some(_) => {
                    record.fired = true;
                }
                None => {
                    book.watches.remove(&id);
                }
            }
            ended = true;
        }
        if ended {
            self.save();
            log!("watch records brought in line with the extension");
        }
        Ok(())
    }

    // ---------- files from and to the extension ----------

    fn on_extension_request(&self, op: &str, p: &Value) -> Result<(), (&'static str, String)> {
        if op != "file.chunk" {
            return Err(("UNSUPPORTED", format!("unknown op {op}")));
        }
        let id = p["transfer"].as_str().unwrap_or("");
        let mut transfer = self.incoming.borrow().get(id).cloned();
        // A file the page built during an ordinary click, which the extension caught: it goes to Downloads, the way Chrome
        // would have saved it, and the click's result says where
        if transfer.is_none() && p["seq"] == 0 && self.actions.get() > 0 && id.len() > 1 && id.starts_with('c') && id.chars().all(|c| c.is_ascii_digit() || c.is_ascii_lowercase()) {
            transfer = self.open_transfer(sys::downloads_folder().join(files::part_name()), Some(id)).ok();
        }
        let Some(transfer) = transfer else { return Err(("INVALID_ARGUMENT", format!("unknown transfer {id}"))) };
        if p["seq"].as_u64() != Some(transfer.seq.get()) {
            return Err(("INVALID_ARGUMENT", format!("chunk {} came where {} was expected", p["seq"], transfer.seq.get())));
        }
        let bytes = BASE64.decode(p["data"].as_str().unwrap_or("")).map_err(|_| ("INVALID_ARGUMENT", "the chunk is not base64".to_string()))?;
        match &mut *transfer.out.borrow_mut() {
            Some(out) => out.write_all(&bytes).map_err(|error| ("INTERNAL", error.to_string()))?,
            None => return Err(("INVALID_ARGUMENT", format!("transfer {id} has ended"))),
        }
        transfer.seq.set(transfer.seq.get() + 1);
        transfer.bytes.set(transfer.bytes.get() + bytes.len() as u64);
        for (field, value) in [(&transfer.name, &p["name"]), (&transfer.mime, &p["mime"])] {
            if let Some(value) = value.as_str().filter(|v| !v.is_empty()) {
                *field.borrow_mut() = Some(value.into());
            }
        }
        if p["last"] == true {
            *transfer.out.borrow_mut() = None;
            if transfer.auto {
                self.incoming.borrow_mut().remove(id);
                self.save_caught(&transfer);
            }
        }
        Ok(())
    }

    fn save_caught(&self, transfer: &Transfer) {
        let outcome = if transfer.bytes.get() == 0 {
            let _ = fs::remove_file(&transfer.file);
            json!({ "error": "The download capture received no bytes. Nothing was saved." })
        } else {
            let folder = sys::downloads_folder();
            let to = files::unique_path(&folder, &files::safe_name(transfer.name.borrow().as_deref().unwrap_or("")));
            if let Err(error) = files::move_file(&transfer.file, &to) {
                return log!("could not save a captured download: {error}");
            }
            sys::mark_of_the_web(&to, None, None);
            log!("saved a file the page built during a click {}", to.display());
            json!({ "saved": to, "bytes": transfer.bytes.get() })
        };
        self.auto_saved.borrow_mut().insert(transfer.id.clone(), (outcome, now_ms()));
    }
    /// What became of a file the page built during an action, by the transfer the action's effect names
    pub fn caught(&self, transfer: &Value) -> Option<Value> {
        self.auto_saved.borrow().get(transfer.as_str()?).map(|(outcome, _)| outcome.clone())
    }

    pub fn open_transfer(&self, file: PathBuf, id: Option<&str>) -> Result<Rc<Transfer>, ToolError> {
        // A new file, never one that exists
        let out = private().write(true).create_new(true).open(&file).map_err(|error| ToolError::new("INTERNAL", format!("Could not write to {}: {error}.", file.display())))?;
        let transfer = Rc::new(Transfer {
            id: id.map(String::from).unwrap_or_else(|| format!("x{}", random_hex(4))),
            file,
            out: RefCell::new(Some(out)),
            seq: Cell::new(0),
            bytes: Cell::new(0),
            name: RefCell::default(),
            mime: RefCell::default(),
            auto: id.is_some(),
        });
        self.incoming.borrow_mut().insert(transfer.id.clone(), transfer.clone());
        Ok(transfer)
    }
    pub fn close_transfer(&self, transfer: &Transfer, keep: bool) {
        self.incoming.borrow_mut().remove(&transfer.id);
        *transfer.out.borrow_mut() = None;
        if !keep {
            let _ = fs::remove_file(&transfer.file);
        }
    }

    /// Sends a local file's bytes to the extension and gives the entry upload.set takes
    pub async fn send_file(&self, path: &str) -> Answer {
        let data = fs::read(path).map_err(|error| ToolError::new("UPLOAD_FAILED", format!("{path} could not be read: {error}.")))?;
        let transfer = format!("u{}", random_hex(4));
        let chunks: Vec<&[u8]> = if data.is_empty() { vec![&[]] } else { data.chunks(CHUNK_BYTES).collect() };
        for (seq, chunk) in chunks.iter().enumerate() {
            self.ask("file.chunk", json!({ "transfer": transfer, "seq": seq, "data": BASE64.encode(chunk), "last": seq + 1 == chunks.len() }), tools::OP_MS).await?;
        }
        let name = std::path::Path::new(path).file_name().unwrap_or_default().to_string_lossy();
        Ok(json!({ "transfer": transfer, "name": name, "bytes": data.len() }))
    }

    // ---------- status ----------

    pub async fn status(&self) -> Value {
        // The switch for run_script tells nobody when it is turned on
        let off = self.ext().is_some_and(|e| e.hello.borrow()["userScripts"] == false);
        if off && let Ok(info) = self.send("extension.info", json!({}), 2000).await && info["userScripts"].is_boolean() && let Some(ext) = self.ext() {
            ext.hello.borrow_mut()["userScripts"] = info["userScripts"].clone();
        }
        let running = chrome::running();
        let ext = self.ext();
        let host = sys::registered_host().is_some() || STATE.join("native-host.json").exists();
        let p = text::phrase;
        let mut missing = Vec::new();
        if ext.is_none() && !host {
            missing.push(p("status.missing_host", &[("install", install::COMMAND)]));
        }
        if !running {
            missing.push(p("status.missing_chrome", &[]));
        } else if ext.is_none() {
            missing.push(match self.in_use().filter(|_| !self.exts.borrow().is_empty()) {
                Some(profile) => p("status.missing_profile", &[("profile", &profile.label())]),
                None => p("status.missing_extension", &[]),
            });
        }
        // Chrome must run the extension files this program installed
        let build = ext.as_ref().map(|e| e.hello.borrow()["build"].clone()).unwrap_or(Value::Null);
        if ext.is_some() && build != BUILD.as_str() && ext.as_ref().is_some_and(|e| self.reloads_left(e) > 0) {
            missing.push(p("status.finishing", &[]));
        } else if ext.is_some() && build != BUILD.as_str() {
            let folder = if *IS_INSTALLED { EXTENSION.clone() } else { ME.parent().unwrap_or(&ME).join("extension") };
            missing.push(extension_elsewhere(build.as_str(), &BUILD, &folder.to_string_lossy()));
        }
        let helper = self.helper.state();
        if ext.is_some() && Helper::supported() && helper["running"] == false && helper["lastError"].is_string() {
            missing.push(p("status.helper_down", &[("error", helper["lastError"].as_str().unwrap())]));
        }
        if let Some(ext) = ext.as_ref().filter(|e| e.hello.borrow()["userScripts"] == false) {
            let _ = ext;
            missing.push(p("status.user_scripts", &[]));
        }
        let extension = match &ext {
            Some(ext) => {
                let hello = ext.hello.borrow();
                json!({ "connected": true, "version": hello["extension"], "build": hello["build"], "browser": hello["browser"], "since": iso(ext.since) })
            }
            None => json!({ "connected": false }),
        };
        json!({
            "server": { "version": *VERSION, "build": *BUILD, "pid": std::process::id(), "startedAt": iso(self.started_at), "installed": *IS_INSTALLED },
            "update": update::status(),
            "chrome": { "running": running },
            "extension": extension,
            "profile": self.told(),
            "profiles": self.all_profiles(),
            "helper": helper,
            "agents": self.sessions.borrow().values().filter(|s| s.adapters > 0).count(),
            "dialogs": self.dialogs.open(),
            "stateFolder": *STATE,
            "notSetUp": !host,
            "ok": missing.is_empty(),
            "missing": missing,
        })
    }
}
