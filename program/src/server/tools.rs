//! What each tool does. A handler gets the agent's session and its arguments and gives data that render.rs words.
use super::{
    dialogs::{Waiter, confirm_saved, helper_window, is_prompt, prompt_shape},
    stage::Unless,
    ext::Transfer,
    *,
};
use crate::{
    files::{confirm_file, held_back, move_file, over_plain_http, part_name, resolve_folder, safe_name, unique_path},
    helper_client::Press as HelperPress,
    render::truthy,
    sys,
};
use base64::{Engine, engine::general_purpose::STANDARD as BASE64};
use std::path::{Path, PathBuf};

pub const OP_MS: i64 = 30_000;

/// 812 from t812
pub fn tab_id(tab: &Value) -> Result<i64, ToolError> {
    let text = match tab {
        Value::String(text) => text.trim().to_string(),
        other => other.to_string(),
    };
    let digits = text.strip_prefix('t').unwrap_or(&text);
    digits.parse().ok().filter(|_| digits.bytes().all(|b| b.is_ascii_digit())).ok_or_else(|| ToolError::new("INVALID_ARGUMENT", format!("tab must look like t812, not {text}.")))
}
fn invalid(why: impl Into<String>) -> ToolError {
    ToolError::new("INVALID_ARGUMENT", why)
}

/// An address as the address bar takes it: one without a scheme is an https address (http for this computer itself),
/// never a path inside the extension, which is what Chrome makes of it otherwise
fn full_address(url: &str) -> String {
    let text = url.trim();
    let end = |c: char| "/\\?#".contains(c);
    // A scheme is a word and a colon, except where what follows the colon is a port: localhost:3000 is a host
    if let Some((scheme, rest)) = text.split_once(':') {
        let word = scheme.starts_with(|c: char| c.is_ascii_alphabetic()) && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
        let port = rest.split(end).next().unwrap_or("");
        if word && (port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit())) {
            return text.into();
        }
    }
    let host = text.split(|c| end(c) || c == ':').next().unwrap_or("").to_lowercase();
    let own = host == "localhost" || (host.starts_with("127.") && host.split('.').count() == 4 && host.split('.').all(|p| p.parse::<u8>().is_ok())) || text.starts_with("[::1]");
    format!("{}://{text}", if own { "http" } else { "https" })
}

fn host_of(url: &str) -> &str {
    let rest = url.split_once("://").map(|(_, rest)| rest).unwrap_or("");
    let authority = rest.split(['/', '\\', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    host.rsplit_once(':').filter(|(_, port)| port.bytes().all(|b| b.is_ascii_digit())).map_or(host, |(host, _)| host)
}

/// A copy of some fields, those that are there
pub fn pick(from: &Value, keys: &[&str]) -> Value {
    let mut out = json!({});
    for key in keys {
        if !from[*key].is_null() {
            out[*key] = from[*key].clone();
        }
    }
    out
}
pub fn merge(mut into: Value, from: Value) -> Value {
    if let Value::Object(fields) = from {
        for (key, value) in fields {
            into[key] = value;
        }
    }
    into
}

/// Whether anything was seen to happen after a real click. A click that changed nothing is reported as observed: "none"
/// and never as confirmed.
fn observed(mut effect: Value) -> Value {
    let any = |key: &str| match &effect[key] {
        Value::Array(items) => !items.is_empty(),
        other => truthy(other),
    };
    let seen = ["navigated", "changed", "changes", "newText", "download", "downloads", "chromeDownloads", "dialogs", "openedTabs", "title", "filePicker"].iter().any(|k| any(k));
    effect["observed"] = json!(if seen { "change" } else { "none" });
    if !seen {
        effect["confirmed"] = json!(false);
    }
    effect
}

/// A web page where a file was asked for: a sign-in or "session expired" page that a link redirected to. Saving it under
/// the file's name would report a download that never happened. A file meant to be a page (its own name ends in .html
/// and the like) is kept.
fn unwanted_page(file: &Path, mime: Option<&str>, name: &str) -> bool {
    let name = name.to_lowercase();
    if [".html", ".htm", ".xhtml", ".xhtm", ".mht", ".mhtml"].iter().any(|e| name.ends_with(e)) {
        return false;
    }
    let mime = mime.unwrap_or("").to_lowercase();
    if mime.starts_with("text/html") || mime.starts_with("application/xhtml") {
        return true;
    }
    let mut head = Vec::new();
    use std::io::Read;
    if std::fs::File::open(file).and_then(|f| f.take(512).read_to_end(&mut head)).is_err() {
        return false;
    }
    let head = String::from_utf8_lossy(&head).trim_start_matches('\u{feff}').trim_start().to_lowercase();
    head.starts_with("<!doctype html") || head.starts_with("<html>") || head.starts_with("<html ")
}
fn refuse_page(file: &Path, name: &str, url: Option<&str>) -> ToolError {
    let _ = std::fs::remove_file(file);
    let at = url.map(|u| format!(" ({u})")).unwrap_or_default();
    ToolError::new("DOWNLOAD_FAILED", format!("The site sent a web page instead of {name}{at}, often a sign-in or expired-session page, so nothing was saved. Check the tab is signed in before trying again.")).with(json!({ "reason": "html_instead_of_file" }))
}

/// Puts a finished file in the folder under a name of its own and confirms it
fn place(file: &Path, folder: &Path, name: &str, bytes: Option<u64>, how: &str) -> Answer {
    let target = unique_path(folder, name);
    move_file(file, &target).map_err(|error| ToolError::new("DOWNLOAD_FAILED", format!("The file could not be moved to {}: {error}.", target.display())))?;
    Ok(merge(confirm_file(&target, bytes)?, json!({ "how": how })))
}

tokio::task_local! {
    /// Whether anything of the running call was begun that may have done something
    static ACTED: Rc<Cell<bool>>;
}
pub async fn counting_acts<T>(run: impl Future<Output = T>) -> T {
    ACTED.scope(Rc::default(), run).await
}
/// The running call, told from any other
pub fn this_call() -> Option<Rc<Cell<bool>>> {
    ACTED.try_with(Rc::clone).ok()
}
pub fn acted() {
    let _ = ACTED.try_with(|acted| acted.set(true));
}
/// The extension refuses a step in a page that still hangs with an earlier text in it. Then nothing of the step was done.
pub const PAGE_HANGS: &str = "PAGE_HANGS";
/// The one step so far was refused
pub fn nothing_after_all() {
    let _ = ACTED.try_with(|acted| acted.set(false));
}
/// Whether the running call certainly began nothing yet. Outside a call that is not known.
pub fn nothing_done() -> bool {
    ACTED.try_with(|acted| !acted.get()).unwrap_or(false)
}

/// EXPIRED tells an agent that trying again is safe, and TIMEOUT that the step may have happened. A call has several steps, so which one
/// holds is decided here, by whether anything of the whole call was begun.
fn told_apart(mut error: ToolError, acts: bool) -> ToolError {
    if error.code == "EXPIRED" && !nothing_done() {
        error.code = "TIMEOUT".into();
    } else if error.code == "TIMEOUT" && acts && nothing_done() && error.data["outcomeUnknown"] != true {
        error.code = "EXPIRED".into();
    }
    error
}

impl Server {
    pub async fn tool(&self, session: &str, tool: &str, a: &Value) -> Answer {
        let acts = !["read_page", "find", "scroll", "screenshot", "wait_for", "list_tabs", "status", "open_tab", "close_tab", "show_tab", "browser_prompts"].contains(&tool);
        self.run(session, tool, a).await.map_err(|error| told_apart(error, acts))
    }
    async fn run(&self, session: &str, tool: &str, a: &Value) -> Answer {
        match tool {
            "list_tabs" => return self.list_tabs(session).await,
            "open_tab" => return self.open_tab(session, a).await,
            "close_tab" => return self.close_tab(session, a).await,
            "show_tab" => return self.show_tab(session, a).await,
            "browser_prompts" => return self.browser_prompts(a).await,
            "status" => return Ok(self.status().await),
            "wait_for" => return self.wait_for(session, a).await,
            _ => {}
        }
        let id = tab_id(&a["tab"])?;
        // Reading, scrolling or capturing a page does not take its tab over, and saving a file from it is reading too
        let acts = match tool {
            "read_page" | "find" | "scroll" | "screenshot" | "download" => false,
            "navigate" => truthy(&a["url"]) || truthy(&a["action"]),
            _ => true,
        };
        let whose = self.whose(session, id);
        if (acts || tool == "download") && whose == Whose::Another {
            return Err(Self::not_owned(id));
        }
        if acts || tool == "download" {
            self.touch(session, id);
        }
        let data = match tool {
            "navigate" => self.navigate(id, a).await,
            "read_page" => {
                let params = json!({ "id": id, "mode": a["mode"].as_str().unwrap_or("snapshot"), "scope": a["scope"], "maxChars": a["max_chars"] });
                self.drawn_if_working(id, self.ask("page.read", params, OP_MS)).await
            }
            "find" => self.drawn_if_working(id, self.ask("page.find", json!({ "id": id, "query": a["query"] }), OP_MS)).await,
            "click" => self.click(session, id, a).await,
            "press_key" => self.press_key(session, id, a).await,
            "scroll" => {
                let params = json!({ "action": "scroll", "ref": a["ref"], "direction": a["direction"].as_str().unwrap_or("down") });
                self.act(session, id, params, true).await
            }
            "fill" => self.fill(session, id, a).await,
            "screenshot" => self.screenshot(id, a).await,
            "download" => self.download(session, id, a).await,
            "upload" => self.upload(session, id, a).await,
            "sign_in_with_saved_login" => self.saved_login(id, a).await,
            "run_script" => self.run_script(session, id, a).await,
            _ => Err(ToolError::new("UNSUPPORTED", format!("{tool} is not available in this version."))),
        };
        let mut out = merge(json!({ "tab": format!("t{id}") }), data?);
        if ["read_page", "find", "screenshot"].contains(&tool) {
            let prompts = self.prompts_on(id);
            if !prompts.is_empty() {
                out["prompts"] = json!(prompts);
            }
        }
        Ok(out)
    }

    // ---------- tabs ----------

    async fn list_tabs(&self, session: &str) -> Answer {
        let answer = self.ask("tabs.list", json!({}), OP_MS).await?;
        let windows: Vec<Value> = answer["windows"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|w| {
                let tabs: Vec<Value> = w["tabs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|t| {
                        let id = t["id"].as_i64().unwrap_or(-1);
                        let mut tab = json!({
                            "tab": format!("t{id}"), "position": t["index"].as_i64().unwrap_or(0) + 1, "active": truthy(&t["active"]),
                            "title": t["title"].as_str().unwrap_or(""), "url": t["url"].as_str().unwrap_or(""), "owner": self.whose(session, id).word(),
                        });
                        if truthy(&t["pinned"]) {
                            tab["pinned"] = json!(true);
                        }
                        tab
                    })
                    .collect();
                let mut window = json!({ "window": format!("w{}", w["id"]), "focused": truthy(&w["focused"]), "state": w["state"] });
                if truthy(&w["stage"]) {
                    window["agentWindow"] = json!(true);
                }
                window["tabs"] = json!(tabs);
                window
            })
            .collect();
        Ok(json!({ "windows": windows, "profile": self.told() }))
    }

    /// What an extension step may take of a call's time, leaving the server room to finish the call after it
    fn step_budget(limit: i64, after: i64) -> i64 {
        (limit.min(ms_left()) - after).max(1000)
    }

    /// A working tab opens in the window kept for agents, which the user never sees. One for the user opens in theirs, unselected
    /// unless front is asked for.
    async fn open_tab(&self, session: &str, a: &Value) -> Answer {
        let url = full_address(a["url"].as_str().unwrap_or(""));
        self.ensure_extension().await?; // the time Chrome takes to start does not count against the extension's step
        let (front, new_window) = (a["front"] == true, a["new_window"] == true);
        let shown = a["for_user"] == true || front || new_window;
        let open = random_hex(4);
        self.asked_open.borrow_mut().insert(open.clone(), (session.into(), shown));
        let params = json!({ "url": url, "open": open, "noHelper": !Helper::supported(), "budgetMs": Self::step_budget(OP_MS, 2000) });
        let r = if shown {
            self.ask("tabs.open", merge(params, json!({ "place": "user", "front": front, "newWindow": new_window })), OP_MS).await
        } else {
            self.open_drawn(params).await
        };
        // A tab Chrome opened for a call that heard nothing more is registered all the same, from its event
        let me = self.rc();
        spawn_local(async move {
            sleep(ms(60_000)).await;
            me.asked_open.borrow_mut().remove(&open);
        });
        let r = r?;
        let id = r["id"].as_i64().ok_or_else(|| ToolError::new("INTERNAL", "Chrome gave the new tab no id."))?;
        self.opened(session, id, shown);
        let mut out = json!({
            "tab": format!("t{id}"), "window": format!("w{}", r["windowId"]), "position": r["index"].as_i64().unwrap_or(0) + 1,
            "url": r["url"].as_str().unwrap_or(&url), "title": r["title"].as_str().unwrap_or(""), "profile": self.told(),
        });
        if shown {
            out["shown"] = json!(true);
        }
        if front {
            out["front"] = json!(self.bring_front(id).await);
        }
        Ok(merge(merge(out, pick(&r, &["status"])), downloads_seen(&r)))
    }

    /// Whether Chrome still has this tab, for calls that otherwise decide from ownership alone
    async fn tab_gone(&self, tab: i64) -> Result<(), ToolError> {
        let answer = self.ask("tabs.list", json!({}), OP_MS).await?;
        let there = answer["windows"].as_array().into_iter().flatten().any(|w| w["tabs"].as_array().is_some_and(|tabs| tabs.iter().any(|t| t["id"] == tab)));
        if there { Ok(()) } else { Err(ToolError::new("TAB_NOT_FOUND", format!("t{tab} is closed."))) }
    }
    fn not_owned(tab: i64) -> ToolError {
        ToolError::new("TAB_NOT_OWNED", format!("t{tab} belongs to another agent that is still running."))
    }

    async fn close_tab(&self, session: &str, a: &Value) -> Answer {
        let id = tab_id(&a["tab"])?;
        self.ensure_extension().await?; // ownership is decided against the Chrome run the close goes to
        match self.whose(session, id) {
            Whose::Another => return Err(Self::not_owned(id)),
            Whose::Users if a["user_tab"] != true => {
                self.tab_gone(id).await?;
                return Err(ToolError::new("TAB_NOT_OWNED", format!("t{id} is the user's tab.")));
            }
            _ => {}
        }
        let asking = self.asking_on(id);
        match self.ask("tabs.close", json!({ "id": id }), OP_MS).await {
            // A profile that has only this tab closes with it, and its extension answers no more
            Err(error) if error.code == "EXTENSION_NOT_CONNECTED" && self.profile_closed().await => {}
            answer => drop(answer?),
        }
        self.book.borrow_mut().owners.remove(&id);
        self.save();
        Ok(json!({ "closed": format!("t{id}"), "unanswered": asking }))
    }

    /// Whether the profile this call works in has just closed
    async fn profile_closed(&self) -> bool {
        let Some(folder) = self.in_use().and_then(|p| p.folder) else { return false };
        self.until(5000, || self.ext().is_some() || !crate::chrome::is_open(&folder)).await && self.ext().is_none()
    }

    /// Whether the window of a tab the user is needed in came to the front
    async fn bring_front(&self, tab: i64) -> bool {
        if !Helper::supported() {
            return true; // Chrome was asked, and nothing here can tell
        }
        let came = async {
            let window = self.window_of(tab).await?;
            self.helper.request("window.front", json!({ "window": helper_window(&window) }), 6000, None).await
        };
        match came.await {
            Ok(r) => r["front"] == true,
            Err(error) => {
                log!("a window did not come forward: {} {}", error.code, error.detail);
                false
            }
        }
    }

    /// Puts a tab in the user's window for them, where it stays open
    async fn show_tab(&self, session: &str, a: &Value) -> Answer {
        let id = tab_id(&a["tab"])?;
        self.ensure_extension().await?;
        if self.whose(session, id) == Whose::Another {
            return Err(Self::not_owned(id));
        }
        self.touch(session, id);
        self.clear_stage(id).await;
        let front = a["front"] == true;
        // One whose showing is not settled yet counts as shown already, and is shown for the first time all the same
        let first = self.whose(session, id) == Whose::Mine || self.unsettled.borrow().contains_key(&id);
        // On record before it can stand in the user's window, so nothing that goes wrong from here on leaves it there as a tab that closes
        if first {
            self.mark_shown(id, true);
        }
        let asked = now_ms();
        let r = match self.put_before_user(id, front).await {
            Ok(r) => r,
            Err((error, given)) => {
                if first && !given {
                    self.settle_showing(id, &error, asked).await;
                }
                return Err(error);
            }
        };
        self.unsettled.borrow_mut().remove(&id);
        let mut out = json!({ "tab": format!("t{id}"), "window": format!("w{}", r["windowId"]), "position": r["index"].as_i64().unwrap_or(0) + 1 });
        if front {
            out["front"] = json!(self.bring_front(id).await);
        }
        if first {
            // The user gets it at its ordinary size
            let _ = self.ask("tabs.zoom", json!({ "id": id, "percent": 100 }), 5000).await;
        } else {
            out["already"] = json!(true);
        }
        Ok(out)
    }

    /// Moves a tab to the user's window, or shows the popup window it is in. An error says whether the popup was given to the user by then.
    async fn put_before_user(&self, id: i64, front: bool) -> Result<Value, (ToolError, bool)> {
        let r = self.ask("tabs.show", json!({ "id": id, "front": front }), OP_MS).await.map_err(|error| (error, false))?;
        // A popup stays a window of its own, which the helper kept out of sight
        if r["popup"] == true && Helper::supported() {
            let native = self.popup_window(r["windowId"].as_i64().unwrap_or(-1)).await.map_err(|error| (error, false))?;
            // From here on it can come up late, so it is the user's whatever the helper answers
            self.helper.request("window.give", json!({ "window": native }), 5000, None).await.map_err(|error| (error, true))?;
        }
        Ok(r)
    }

    /// A tab that could not be shown is a working one again once it is certain that it never came to the user's window. Until then, and
    /// when that cannot be told, it stays theirs.
    async fn settle_showing(&self, id: i64, error: &ToolError, asked: i64) {
        let run = self.alive_in(id);
        self.unsettled.borrow_mut().insert(id, asked);
        // The extension ended the step itself, or may still be at it until its time is up
        if !["TIMEOUT", "EXTENSION_NOT_CONNECTED"].contains(&error.code.as_str()) && self.still_out_of_sight(id).await == Some(true) {
            self.unsettled.borrow_mut().remove(&id);
            return self.mark_shown(id, false);
        }
        let me = self.rc();
        self.spawn_here(async move {
            sleep(ms(asked + OP_MS - now_ms())).await;
            for _ in 0..12 {
                sleep(ms(if *FAST { 200 } else { 5000 })).await;
                if me.unsettled.borrow().get(&id) != Some(&asked) || me.alive_in(id).is_some() && me.alive_in(id) != run {
                    return; // shown since, or Chrome restarted
                }
                if me.calls_on.borrow().contains_key(&id) {
                    continue;
                }
                let Some(out_of_sight) = with_deadline(now_ms() + 5000, me.still_out_of_sight(id)).await else { continue };
                // A call can have come meanwhile
                if me.unsettled.borrow().get(&id) == Some(&asked) && !me.calls_on.borrow().contains_key(&id) {
                    me.unsettled.borrow_mut().remove(&id);
                    if out_of_sight {
                        me.mark_shown(id, false);
                    }
                    return;
                }
            }
            me.unsettled.borrow_mut().remove(&id);
        });
    }
    /// Whether a tab is in a window that only agents have. None when Chrome does not say, or no longer has it.
    async fn still_out_of_sight(&self, id: i64) -> Option<bool> {
        let answer = self.send("tabs.list", json!({}), 5000).await.ok()?;
        let window = answer["windows"].as_array()?.iter().find(|w| w["tabs"].as_array().is_some_and(|tabs| tabs.iter().any(|t| t["id"] == id)))?;
        Some(window["stage"] == true || window["type"] == "popup" && Helper::supported())
    }

    async fn navigate(&self, id: i64, a: &Value) -> Answer {
        let moves = truthy(&a["url"]) || truthy(&a["action"]);
        if !moves && a["zoom"].is_null() {
            return Err(invalid("Give a url, or an action of back, forward or reload."));
        }
        self.ensure_extension().await?;
        let mut out = json!({});
        if moves {
            let asking = self.asking_on(id);
            let url = a["url"].as_str().filter(|u| !u.is_empty()).map(full_address);
            let params = json!({ "id": id, "url": url, "action": a["action"], "wait": "load", "budgetMs": Self::step_budget(45_000, 2000) });
            let r = self.drawn_if_working(id, self.ask("tabs.navigate", params, 45_000)).await?;
            out = merge(pick(&r, &["url", "title", "status"]), downloads_seen(&r));
            out["unanswered"] = json!(asking);
        }
        if !a["zoom"].is_null() {
            let r = self.ask("tabs.zoom", json!({ "id": id, "percent": a["zoom"] }), OP_MS).await?;
            out["zoom"] = if r["percent"].is_null() { a["zoom"].clone() } else { r["percent"].clone() };
            if !moves {
                out = merge(out, self.tab_info(id).await.unwrap_or(json!({})));
            }
        }
        Ok(out)
    }

    pub async fn tab_info(&self, tab: i64) -> Option<Value> {
        let answer = self.ask("tabs.list", json!({}), 5000).await.ok()?;
        let tabs = answer["windows"].as_array()?.iter().flat_map(|w| w["tabs"].as_array().into_iter().flatten());
        tabs.into_iter().find(|t| t["id"] == tab).map(|t| pick(t, &["url", "title"]))
    }

    async fn screenshot(&self, id: i64, a: &Value) -> Answer {
        let wanted = match a["path"].as_str().filter(|p| !p.is_empty()) {
            Some(path) if !Path::new(path).is_absolute() => return Err(invalid(format!("path must be a full path, not {path}."))),
            Some(path) => PathBuf::from(path),
            None => STATE.join("screenshots").join(format!("t{id}-{}.png", now_ms())),
        };
        let folder = wanted.parent().unwrap_or(&STATE).to_path_buf();
        std::fs::create_dir_all(&folder).map_err(|error| invalid(format!("The folder {} could not be made: {error}.", folder.display())))?;
        // The image goes to a new file of its own first, and only a whole PNG takes the name, never over an existing file
        let transfer = self.open_transfer(folder.join(part_name()), None)?;
        // The file is not a page's download, so it is not one the page built during a click
        let shot = self.on_screen(id, self.ask("page.screenshot", json!({ "id": id, "transfer": transfer.id, "ref": a["ref"], "videoS": a["video_s"] }), OP_MS)).await;
        self.close_transfer(&transfer, shot.is_ok());
        let shot = shot?;
        let image = std::fs::read(&transfer.file).unwrap_or_default();
        if !image.starts_with(b"\x89PNG\r\n\x1a\n") {
            let _ = std::fs::remove_file(&transfer.file);
            return Err(ToolError::new("INTERNAL", "Chrome sent something that is not a PNG image."));
        }
        let name = wanted.file_name().unwrap_or_default().to_string_lossy();
        let path = unique_path(&folder, &name);
        move_file(&transfer.file, &path).map_err(|error| ToolError::new("INTERNAL", format!("The image could not be saved as {}: {error}.", path.display())))?;
        let mut out = merge(confirm_file(&path, None)?, pick(&shot, &["width", "height", "note", "muted", "videoS"]));
        if image.len() < 1_500_000 {
            out["image"] = json!(BASE64.encode(&image));
        }
        Ok(out)
    }

    async fn wait_for(&self, session: &str, a: &Value) -> Answer {
        let limit = a["timeout_s"].as_i64().unwrap_or(40).clamp(1, 50) * 1000;
        let mut tab = None;
        let watch = match a["watch"].as_str().filter(|w| !w.is_empty()) {
            Some(watch) => watch.to_string(),
            None => {
                let id = tab_id(&a["tab"])?;
                tab = Some(id);
                // Watching never takes a tab over
                let mut until = json!({});
                for (to, from) in [("text", "text"), ("textGone", "text_gone"), ("urlMatches", "url"), ("titleChanges", "title_changes"), ("anyChange", "any_change"), ("ref", "ref"), ("refGone", "ref_gone")] {
                    if !a[from].is_null() && a[from] != false {
                        until[to] = a[from].clone();
                    }
                }
                if until.as_object().unwrap().is_empty() {
                    return Err(invalid("Say what to wait for: text, text_gone, url, title_changes, any_change, ref or ref_gone."));
                }
                let started = self.ask("watch.start", json!({ "id": id, "until": until }), OP_MS).await?;
                let watch = started["watch"].as_str().unwrap_or("").to_string();
                // A running watch keeps its tab in use between calls, until it fires or its session's tabs are closed
                self.book.borrow_mut().watches.insert(watch.clone(), Watch { profile: self.profile_id(), session: session.into(), tab: id, fired: false, waited: now_ms() });
                self.save();
                watch
            }
        };
        let forget = || {
            let known = self.book.borrow_mut().watches.remove(&watch);
            if known.is_some() {
                self.save();
            }
            known.map(|w| w.tab)
        };
        let began = now_ms();
        let watched = tab.or_else(|| self.book.borrow().watches.get(&watch).map(|w| w.tab));
        if let Some(tab) = watched {
            self.draw_opener(tab).await;
        }
        let waiting = self.ask("watch.wait", json!({ "watch": watch, "timeoutMs": limit }), limit + 5000);
        let r = match watched.filter(|_| a["on_screen"] == true) {
            // The watch runs already, so not all of it can be called undone
            Some(tab) => self.on_screen(tab, waiting).await.map_err(|error| if error.code == "PAGE_NOT_DRAWN" { ToolError::new("TIMEOUT", crate::text::phrase("page.not_drawn", &[])) } else { error }),
            None => waiting.await,
        };
        if let Some(known) = self.book.borrow_mut().watches.get_mut(&watch) {
            known.waited = now_ms();
        }
        let r = r.inspect_err(|error| {
            // A watch the extension no longer runs (it reloaded, or Chrome restarted) keeps nothing in use
            if error.code == "WATCH_NOT_FOUND" {
                forget();
            }
        })?;
        if r["fired"] != true {
            return Ok(json!({ "fired": false, "watch": watch, "waited_s": (now_ms() - began + 500) / 1000 }));
        }
        let tab = tab.or(forget()).or(r["tab"].as_i64());
        forget();
        self.stop_watch(watch.clone(), &self.profile_id());
        let mut out = merge(json!({ "fired": true }), pick(&r, &["what", "url", "title", "muted"]));
        if let Some(tab) = tab {
            out["tab"] = json!(format!("t{tab}"));
        }
        Ok(out)
    }

    // ---------- actions ----------

    /// One action in the page, with what followed it. drawn says the page has to be on screen for it to work.
    async fn act(&self, session: &str, id: i64, params: Value, drawn: bool) -> Answer {
        let params = merge(json!({ "id": id }), params);
        let run = self.ask("page.act", params, OP_MS);
        let run = async { if drawn { self.on_screen(id, run).await } else { self.drawn_if_ours(id, run).await } };
        let (mut r, news) = self.expect_dialogs(session, id, run).await?;
        self.after(session, &mut r["effect"]);
        Ok(merge(r, news))
    }

    /// Tabs the page opened because of an action are the acting agent's, and a file it built says where it went
    fn after(&self, session: &str, effect: &mut Value) {
        self.adopt(session, &effect["openedTabs"]);
        if let Some(caught) = self.caught(&effect["download"]["transfer"]) {
            effect["download"] = merge(effect["download"].take(), caught);
        }
    }

    async fn click(&self, session: &str, id: i64, a: &Value) -> Answer {
        let accept = a["confirm_dialogs"] == true;
        if !a["drag_to"].is_null() || !a["drag_by"].is_null() {
            return self.act(session, id, json!({ "action": "drag", "ref": a["ref"], "toRef": a["drag_to"], "by": a["drag_by"] }), true).await;
        }
        if a["hover"] == true {
            return self.act(session, id, json!({ "action": "hover", "ref": a["ref"] }), true).await;
        }
        if a["real"] == true {
            return self.real_click(session, id, a["ref"].as_str().unwrap_or(""), accept).await;
        }
        let mut params = json!({ "action": "click", "ref": a["ref"] });
        if accept {
            params["dialogs"] = json!("accept");
        }
        self.act(session, id, params, false).await
    }

    async fn press_key(&self, session: &str, id: i64, a: &Value) -> Answer {
        let (key, text) = (truthy(&a["key"]), truthy(&a["text"]));
        if key == text {
            return Err(invalid("Give either key, for a key or shortcut, or text, for words to type."));
        }
        let mut params = if key { json!({ "action": "press", "ref": a["ref"], "key": a["key"] }) } else { json!({ "action": "type", "ref": a["ref"], "text": a["text"] }) };
        if a["confirm_dialogs"] == true {
            params["dialogs"] = json!("accept");
        }
        let mut out = self.act(session, id, params, false).await?;
        if text {
            out["typed"] = json!(true);
            hide_secret(&mut out, &a["text"]);
        }
        Ok(out)
    }

    async fn fill(&self, session: &str, id: i64, a: &Value) -> Answer {
        let fields = a["fields"].as_array().cloned().unwrap_or_default();
        let mut done: Vec<Value> = Vec::new();
        let run = async {
            let mut downloads = Vec::new();
            for (at, field) in fields.iter().enumerate() {
                let action = if field["value"].is_boolean() { "check" } else { "fill" };
                let act = self.ask("page.act", json!({ "id": id, "action": action, "ref": field["ref"], "value": field["value"] }), OP_MS);
                // Two calls that act on one tab mostly wait for each other. One that did not, such as a new address, ends this one.
                let mine = |last: &Rc<Cell<bool>>| this_call().is_some_and(|call| Rc::ptr_eq(&call, last));
                let stopped = at > 0 && !self.last_act.borrow().get(&id).is_none_or(mine);
                let mut r = match if stopped { Err(ToolError::new("FILL_STOPPED", "")) } else { act.await } {
                    Ok(r) => r,
                    Err(mut error) => {
                        // What was already set stays set, so the agent hears how each field was left
                        let named = |fields: &[Value]| fields.iter().map(|f| format!("[{}]", render::line(&f["ref"]))).collect::<Vec<_>>().join(", ");
                        let begun = !["EXPIRED", "FILL_STOPPED", PAGE_HANGS].contains(&error.code.as_str()) || error.data["part"] == true;
                        let mut left = vec![];
                        if !error.detail.is_empty() {
                            left.push(error.detail.clone());
                        }
                        if !done.is_empty() {
                            left.push(format!("Set before this: {}.", named(&done)));
                        }
                        if error.data["part"] == true {
                            left.push(format!("{} holds only a part.", named(&fields[at..=at])));
                        } else if ["TIMEOUT", "EXTENSION_NOT_CONNECTED"].contains(&error.code.as_str()) {
                            left.push(format!("{} may hold only a part.", named(&fields[at..=at])));
                        }
                        let rest = &fields[at + usize::from(begun)..];
                        if !rest.is_empty() {
                            left.push(format!("Not begun: {}.", named(rest)));
                        }
                        error.detail = left.join(" ");
                        return Err(error);
                    }
                };
                self.after(session, &mut r["effect"]);
                downloads.extend(r["effect"]["chromeDownloads"].as_array().cloned().unwrap_or_default());
                hide_secret(&mut r, &field["value"]);
                done.push(merge(json!({ "ref": field["ref"] }), r));
            }
            Ok(json!({ "effect": { "chromeDownloads": downloads } }))
        };
        let (_, news) = self.expect_dialogs(session, id, self.drawn_if_ours(id, run)).await?;
        Ok(merge(json!({ "fields": done }), news))
    }

    async fn run_script(&self, session: &str, id: i64, a: &Value) -> Answer {
        let limit = a["timeout_s"].as_i64().unwrap_or(20).clamp(1, 50) * 1000;
        let world = if a["world"] == "isolated" { "user" } else { "main" };
        let params = json!({ "id": id, "code": a["code"], "frame": a["frame"], "world": world, "timeoutMs": limit });
        let ran = self.expect_dialogs(session, id, self.drawn_if_ours(id, self.ask("page.script", params, limit + 5000))).await;
        let (mut r, news) = ran.map_err(|mut error| {
            if error.code == "TIMEOUT" {
                error.detail = format!("{} The script may still be running in the page.", error.detail);
            }
            error
        })?;
        self.after(session, &mut r["effect"]);
        Ok(merge(r, news))
    }

    // ---------- a real click ----------

    /// A click the page takes as a person's, for controls that refuse a scripted one. The helper sends the press to the page's
    /// own window while it is out of sight, which moves neither the pointer nor the user's focus. What the page then shows
    /// is reported as observed, never as a verdict on whether the click worked.
    async fn real_click(&self, session: &str, id: i64, element: &str, accept: bool) -> Answer {
        let control = self.control_name(id, element).await;
        let press = Press { element, accept, wait_download: None, waiter: None };
        let (mut r, news) = self.expect_dialogs(session, id, self.trusted_click(id, &press)).await?;
        self.after(session, &mut r["effect"]);
        let mut out = json!({ "ref": element, "real": true });
        if let Some(control) = control {
            out["control"] = json!(control);
        }
        Ok(merge(merge(out, r), news))
    }

    /// A press in a page brings Chrome forward for a moment when the user is in another of its windows, so it waits until their
    /// hands are still. When they never are, nothing is pressed.
    async fn press(&self, id: i64, op: &str, params: Value, limit: i64, press: HelperPress) -> Answer {
        let end = now_ms() + 25_000.min(ms_left() - 10_000);
        loop {
            let answer = self.helper.request(op, params.clone(), limit, Some(press.clone())).await;
            let me = self.rc();
            self.spawn_here(async move { drop(me.send("page.observe", json!({ "id": id, "phase": "pressed" }), 3000).await) });
            match answer {
                Err(error) if error.code == "USER_BUSY" && now_ms() < end => sleep(ms(200)).await,
                answer => return answer,
            }
        }
    }

    /// The page watched around a click the extension does not make itself, as it does around its own
    async fn watching(&self, id: i64, p: &Press<'_>, press: impl Future<Output = Answer>) -> Result<(Value, Option<Value>), ToolError> {
        let mut start = json!({ "id": id, "ref": p.element, "phase": "start", "marksPress": true });
        if p.accept {
            start["dialogs"] = json!("accept");
        }
        let watching = match self.ask("page.observe", start, 10_000).await {
            Err(error) if error.code == PAGE_HANGS => return Err(error), // refused, so nothing is pressed either
            started => started.is_ok(),
        };
        let end = json!({ "id": id, "phase": "end", "waitDownloadMs": p.wait_download });
        let pressed = match press.await {
            Ok(pressed) => pressed,
            Err(error) => {
                if watching {
                    let me = self.rc();
                    self.spawn_here(async move {
                        let _ = me.send("page.observe", end, 25_000).await;
                    });
                }
                return Err(error);
            }
        };
        if !watching {
            return Ok((pressed, None));
        }
        let seen = self.ask("page.observe", end, 25_000 + p.wait_download.unwrap_or(0)).await;
        let seen = seen.inspect_err(|error| log!("reading what followed a real click failed: {}", error.detail)).ok();
        Ok((pressed, seen.map(|s| if s["effect"].is_object() { s["effect"].clone() } else { json!({}) })))
    }

    async fn trusted_click(&self, id: i64, p: &Press<'_>) -> Answer {
        if !Helper::supported() {
            return Err(ToolError::new("UNSUPPORTED", "This system has no desktop helper."));
        }
        let run = async |window: Value| {
            let place = self.ask("page.rect", json!({ "id": id, "ref": p.element }), OP_MS).await?;
            let request = json!({
                "window": if window.is_null() { self.placed_window(id, &place).await } else { window },
                "target": merge(place["rect"].clone(), pick(&place, &["devicePixelRatio", "viewport"])),
            });
            let (_, effect) = self.watching(id, p, self.press(id, "input.post", request, 10_000, self.page_agrees(id, p, &place["window"]["id"]))).await?;
            let effect = effect.unwrap_or_else(|| json!({ "note": "What followed the click could not be read." }));
            Ok(json!({ "effect": observed(merge(effect, json!({ "did": "real click" }))) }))
        };
        self.staged(id, run, Unless::Always).await
    }

    /// The window a place on a page is in, as the helper can find it
    async fn placed_window(&self, id: i64, place: &Value) -> Value {
        let tabs = self.window_of(id).await.map(|w| w["tabs"].clone()).unwrap_or(Value::Null);
        helper_window(&merge(place["window"].clone(), json!({ "activeTabTitle": place["title"], "tabs": tabs })))
    }

    /// The page's own check, made by the helper just before a press at a point (CSS pixels of the viewport): the tab still
    /// shows in the Chrome window the helper was sent to press in, and the element is what is under the point. A wait for the
    /// dialog the press raises starts as the press goes out, so none that opened before it counts.
    fn page_agrees(&self, id: i64, press: &Press<'_>, window: &Value) -> HelperPress {
        let (me, element, window, waiter) = (self.rc(), press.element.to_string(), window.clone(), press.waiter.clone());
        let pressed_in = window.as_i64();
        // The helper asks from outside the call, and the page is in the call's profile
        let here = self.here().unwrap_or_default();
        let agrees = Rc::new(move |point: Value| {
            let (me, element, window, here) = (me.clone(), element.clone(), window.clone(), here.clone());
            Box::pin(async move {
                let no = |code: &str, why: String| json!({ "go": false, "code": code, "message": why });
                let hit = me.ask("page.hit", json!({ "id": id, "ref": element, "x": point["x"], "y": point["y"], "windowId": window }), 5000);
                match me.within(here.clone(), hit).await {
                    Ok(r) if truthy(&r["hit"]) && r["tabActive"] != false && !truthy(&r["otherWindow"]) => {
                        // From now until `pressed` a press in the page is this one, and not the user's
                        match me.within(here, me.ask("page.observe", json!({ "id": id, "phase": "press" }), 3000)).await {
                            Err(error) if error.code == PAGE_HANGS => no(PAGE_HANGS, error.detail),
                            _ => json!({ "go": true }),
                        }
                    }
                    Err(error) => no(&error.code, error.detail),
                    Ok(r) if truthy(&r["otherWindow"]) => no("NOT_VISIBLE", format!("t{id} moved to another Chrome window.")),
                    Ok(r) if r["tabActive"] == false => no("NOT_VISIBLE", format!("t{id} was no longer the tab showing in its window.")),
                    Ok(r) if truthy(&r["outside"]) => no("COVERED", format!("[{element}] is outside the visible page.")),
                    Ok(r) if truthy(&r["coveredBy"]) => no("COVERED", format!("The page has {} over it.", render::line(&r["coveredBy"]))),
                    Ok(_) => no("COVERED", String::new()),
                }
            }) as std::pin::Pin<Box<dyn Future<Output = Value>>>
        });
        let acted = ACTED.try_with(Rc::clone).unwrap_or_default();
        let sent = Rc::new(move |at| {
            acted.set(true);
            if let (Some(waiter), Some(window)) = (&waiter, pressed_in) {
                waiter.arm(window, at);
            }
        });
        HelperPress { agrees, sent }
    }

    /// The control a ref names, as the page shows it (role and name), so a real click's result names it like a click does
    async fn control_name(&self, id: i64, element: &str) -> Option<String> {
        let r = self.ask("page.read", json!({ "id": id, "mode": "snapshot", "scope": element, "maxChars": 400 }), 8000).await.ok()?;
        r["text"].as_str()?.lines().map(str::trim).find(|l| l.starts_with(&format!("[{element}]"))).map(String::from)
    }

    // ---------- downloads ----------

    async fn download(&self, session: &str, id: i64, a: &Value) -> Answer {
        let folder = resolve_folder(a["folder"].as_str().filter(|f| !f.is_empty()))?;
        let filename = a["filename"].as_str().filter(|f| !f.is_empty()).map(safe_name);
        let (element, url) = (a["ref"].as_str().filter(|r| !r.is_empty()), a["url"].as_str().filter(|u| !u.is_empty()));
        if element.is_none() && url.is_none() {
            // Answers a Save As that is already open, or one that appears shortly
            let window = self.window_of(id).await?;
            let mut params = json!({ "folder": folder, "existing": true, "window": helper_window(&window) });
            if let Some(name) = &filename {
                params["path"] = json!(folder.join(name));
            }
            let answer = self.helper.request("file_dialog.save", params, 15_000, None).await?;
            return Ok(merge(confirm_saved(&answer).await?, json!({ "how": "save_as" })));
        }
        // First route: fetch inside the signed-in page, so cookies and sign-in come along
        let transfer = self.open_transfer(folder.join(part_name()), None)?;
        let fetched = self.ask("download.fetch", json!({ "id": id, "ref": element, "url": url, "transfer": transfer.id }), 60_000).await;
        self.close_transfer(&transfer, fetched.is_ok());
        let failed = match fetched {
            Ok(r) => {
                let name = filename.unwrap_or_else(|| safe_name(r["name"].as_str().or(transfer.name.borrow().as_deref()).unwrap_or("")));
                if unwanted_page(&transfer.file, r["mime"].as_str().or(transfer.mime.borrow().as_deref()), &name) {
                    return Err(refuse_page(&transfer.file, &name, r["url"].as_str()));
                }
                sys::mark_of_the_web(&transfer.file, r["url"].as_str().or(url), r["pageUrl"].as_str());
                return place(&transfer.file, &folder, &name, r["bytes"].as_u64().or(Some(transfer.bytes.get())), "page_fetch");
            }
            Err(error) => error,
        };
        // A web page where the file should be (an expired sign-in) ends here: clicking the link would only open it
        if failed.code == "NOT_A_FILE" || failed.data["reason"] == "html_instead_of_file" || failed.detail.to_lowercase().contains("web page instead of the file") {
            return Err(ToolError::new("DOWNLOAD_FAILED", failed.detail).with(json!({ "reason": "html_instead_of_file" })));
        }
        let Some(element) = element.filter(|_| ["FETCH_FAILED", "UNSUPPORTED", "NOT_A_LINK"].contains(&failed.code.as_str())) else { return Err(failed) };
        // Second route, for files a page makes in script: click and catch the page's bytes or Chrome's own download. It runs
        // while no other action can raise a dialog in the same window. A Save As in this tab's window is answered only
        // when the click itself reports Chrome asking where to save.
        let window = self.window_id_of(id).await?;
        let by_click = ByClick { session, id, element, folder: &folder, filename, window };
        self.with_window(self.turn_of(id, window), async {
            // One press as a person's, which every button takes. A scripted click some ignore, and a second press could start
            // the download twice.
            if Helper::supported() { self.trusted_download(&by_click).await } else { self.click_download(&by_click, &failed).await }
        })
        .await
    }

    async fn click_download(&self, d: &ByClick<'_>, fetch_error: &ToolError) -> Answer {
        let mut save_as = self.dialogs.wait_for("save", d.session, d.id);
        save_as.waiter().arm(d.window, now_ms());
        let transfer = self.open_transfer(d.folder.join(part_name()), None)?;
        let started = now_ms();
        let clicked = {
            // Bytes the page builds may arrive under a transfer id of the extension's own
            let _running = Counted::new(&self.actions);
            self.drawn_if_ours(d.id, self.ask("download.click", json!({ "id": d.id, "ref": d.element, "transfer": transfer.id }), 45_000)).await
        };
        let r = match clicked {
            Ok(r) => r,
            Err(mut error) => {
                self.close_transfer(&transfer, false);
                self.adopt(d.session, &error.data["effect"]["openedTabs"]);
                // A refused download often comes with a Chrome prompt (several downloads, a blocked file): name it
                let raised = self.prompts_raised(started, self.window_id_of(d.id).await.unwrap_or(d.window)).await;
                if !raised.is_empty() {
                    error.set("prompts", json!(raised));
                }
                // Codes that say something specific (a timeout, a download that could be someone else's) keep their own name
                const KEEP: [&str; 8] = [PAGE_HANGS, "TIMEOUT", "DOWNLOAD_AMBIGUOUS", "TAB_NOT_FOUND", "ELEMENT_NOT_FOUND", "ELEMENT_STALE", "NOT_INTERACTABLE", "EXTENSION_NOT_CONNECTED"];
                let code = if KEEP.contains(&error.code.as_str()) { error.code.as_str() } else { "DOWNLOAD_FAILED" };
                return Err(ToolError::new(code, format!("Fetching in the page failed ({}) and so did the click: {}", fetch_error.detail, error.detail)).with(error.data));
            }
        };
        self.adopt(d.session, &r["openedTabs"]);
        let from_page = r["transfer"].is_string() && r["how"] == "page";
        let own = from_page && r["transfer"] == transfer.id.as_str();
        self.close_transfer(&transfer, own);
        if own {
            return self.page_built(d, &transfer, &r);
        }
        if from_page {
            // The capture came under another transfer id, so its file went to Downloads first: it moves where it was asked
            return self.page_caught(d, &r);
        }
        self.chrome_saved(d, &r, &mut save_as, started).await
    }

    /// The same download through a click the page takes as a person's
    async fn trusted_download(&self, d: &ByClick<'_>) -> Answer {
        let mut save_as = self.dialogs.wait_for("save", d.session, d.id);
        let started = now_ms();
        let r = {
            let _running = Counted::new(&self.actions);
            self.trusted_click(d.id, &Press { element: d.element, accept: false, wait_download: Some(20_000), waiter: Some(save_as.waiter()) }).await?
        };
        let effect = &r["effect"];
        self.adopt(d.session, &effect["openedTabs"]);
        if truthy(&effect["download"]) {
            return self.page_caught(d, &effect["download"]);
        }
        let downloads = effect["chromeDownloads"].as_array().cloned().unwrap_or_default();
        if downloads.len() > 1 {
            return Err(ToolError::new("DOWNLOAD_AMBIGUOUS", "").with(json!({ "effect": effect })));
        }
        let mut item = downloads.into_iter().next().unwrap_or(json!({}));
        // Chrome names a download as soon as the site answers, so one that still waits with no name has its Save As up. Without
        // such a download of this click's own, a Save As in the window belongs to something else.
        if !item["downloadId"].is_null() {
            item["how"] = json!("chrome");
            item["saveAsShown"] = json!(!truthy(&item["filename"]) && item["state"].as_str().is_none_or(|s| s == "in_progress"));
        }
        self.chrome_saved(d, &item, &mut save_as, started).await
    }

    /// The page built the file and the extension caught its bytes in this call's own transfer
    fn page_built(&self, d: &ByClick<'_>, transfer: &Transfer, r: &Value) -> Answer {
        let suggested = r["name"].as_str().or(r["suggestedName"].as_str());
        let name = d.filename.clone().unwrap_or_else(|| safe_name(suggested.or(transfer.name.borrow().as_deref()).unwrap_or("")));
        if unwanted_page(&transfer.file, r["mime"].as_str().or(transfer.mime.borrow().as_deref()), &name) {
            return Err(refuse_page(&transfer.file, &name, None));
        }
        if r["bytes"] == 0 || transfer.bytes.get() == 0 {
            let _ = std::fs::remove_file(&transfer.file);
            return Err(ToolError::new("DOWNLOAD_FAILED", format!("The page's file ({name}) arrived empty, so nothing was saved.")).with(json!({ "reason": "empty_capture", "filename": name })));
        }
        sys::mark_of_the_web(&transfer.file, None, r["pageUrl"].as_str());
        place(&transfer.file, d.folder, &name, r["bytes"].as_u64().or(Some(transfer.bytes.get())), "click_capture")
    }

    fn page_caught(&self, d: &ByClick<'_>, r: &Value) -> Answer {
        let failed = |why: &str, reason: &str| Err(ToolError::new("DOWNLOAD_FAILED", why).with(json!({ "reason": reason })));
        let Some(caught) = self.caught(&r["transfer"]) else { return failed("The page built a file, but its bytes did not arrive, so nothing was saved.", "capture_lost") };
        if let Some(why) = caught["error"].as_str() {
            return failed(why, "empty_capture");
        }
        self.auto_saved.borrow_mut().remove(r["transfer"].as_str().unwrap_or(""));
        let saved = PathBuf::from(caught["saved"].as_str().unwrap_or(""));
        let name = d.filename.clone().unwrap_or_else(|| saved.file_name().unwrap_or_default().to_string_lossy().into_owned());
        if unwanted_page(&saved, r["mime"].as_str(), &name) {
            return Err(refuse_page(&saved, &name, None));
        }
        let bytes = caught["bytes"].as_u64();
        if d.filename.is_none() && saved.parent().is_some_and(|p| same_path(p, d.folder)) {
            return Ok(merge(confirm_file(&saved, bytes)?, json!({ "how": "click_capture" })));
        }
        place(&saved, d.folder, &name, bytes, "click_capture")
    }

    /// Chrome's own download: its Save As answered, or a finished file in Downloads moved to where it was asked
    async fn chrome_saved(&self, d: &ByClick<'_>, r: &Value, save_as: &mut super::dialogs::Waiting<'_>, started: i64) -> Answer {
        if truthy(&r["saveAsShown"]) {
            if let Some(dialog) = save_as.dialog(45_000.min(ms_left() - 12_000)).await {
                let mut params = json!({ "folder": d.folder, "existing": true, "window": dialog.owner(), "dialog": dialog.id() });
                if let Some(name) = &d.filename {
                    params["path"] = json!(d.folder.join(name));
                }
                let answer = self.helper.request("file_dialog.save", params, 10_000, None).await?;
                return Ok(merge(confirm_saved(&answer).await?, json!({ "how": "click_save_as" })));
            }
            return Err(ToolError::new("DIALOG_UNANSWERED", "Chrome asked where to save, but no Save As window could be tied to this tab's window, so none was answered."));
        }
        // A large file takes longer than the extension looks after a click, so Chrome's own word on it is followed from here
        let mut now = r.clone();
        let goes_to = |now: &Value| now["filename"].as_str().filter(|f| !f.is_empty()).map(String::from);
        if let Some(id) = r["downloadId"].as_i64().filter(|_| r["how"] == "chrome" && r["state"] == "in_progress") {
            let end = now_ms().saturating_add(ms_left()) - 10_000;
            let key = (self.profile_id(), id);
            let mut nth = None;
            let began = now_ms();
            loop {
                let known = self.downloads.borrow().get(&key).cloned().unwrap_or_default();
                let another = known.nth > 0 && *nth.get_or_insert(known.nth) != known.nth;
                let named = |v: &Value| v["filename"].as_str().filter(|f| !f.is_empty()).map(String::from);
                if another || named(&now).zip(named(&known.told)).is_some_and(|(a, b)| a != b) {
                    return Err(ToolError::new("DOWNLOAD_FAILED", "Chrome gave this download's number to another one before it ended, so what became of it is not known."));
                }
                now = merge(now, pick(&known.told, &["state", "filename"]));
                if now["state"] != "in_progress" {
                    now["bytes"] = Value::Null; // it was counted while the file still grew
                    break;
                }
                // Whether a form, a script or a plain address made this file, Chrome does not say, so only the user's Keep is named
                if held_back(r) && now_ms() - began > 1500 {
                    let file = goes_to(&now).unwrap_or_else(|| "the file".into());
                    return Err(ToolError::new("DOWNLOAD_HELD", format!("It has all of {file}.")).with(pick(&now, &["filename"])));
                }
                if now_ms() >= end {
                    // Chrome tells nothing when the last bytes come, so over plain http it may be held back by now
                    let code = if over_plain_http(r["url"].as_str().unwrap_or("")) { "DOWNLOAD_UNSURE" } else { "DOWNLOAD_RUNNING" };
                    let to = goes_to(&now).map(|f| format!("It goes to {f}.")).unwrap_or_default();
                    return Err(ToolError::new(code, to).with(pick(&now, &["filename"])));
                }
                sleep(ms(250)).await;
            }
        }
        let r = &now;
        // Only a download the extension tied to this click, finished, and in the Downloads folder is moved
        let filename = r["filename"].as_str().unwrap_or("");
        let (true, Some(download), false) = (r["how"] == "chrome" && r["state"] == "complete", r["downloadId"].as_i64(), filename.is_empty()) else {
            let raised = self.prompts_raised(started, self.window_id_of(d.id).await.unwrap_or(d.window)).await;
            let state = r["state"].as_str().map(|s| format!(" (state {s})")).unwrap_or_default();
            let error = ToolError::new("DOWNLOAD_FAILED", format!("Chrome reported no finished download for this click{state}."));
            return Err(if raised.is_empty() { error } else { error.with(json!({ "prompts": raised })) });
        };
        let file = Path::new(filename);
        let within = |folder: &Path| {
            let plain = |p: &Path| p.to_string_lossy().replace('\\', "/").to_lowercase();
            plain(file).starts_with(&(plain(folder).trim_end_matches('/').to_string() + "/"))
        };
        if !within(&sys::downloads_folder()) {
            return Err(ToolError::new("DOWNLOAD_FAILED", format!("Chrome saved the file at {filename}, outside Downloads, so it was left where it is.")).with(json!({ "saved": filename })));
        }
        // One download, one owner: an id already given to a call is never moved again
        if !self.claimed.borrow_mut().insert((self.profile_id(), download)) {
            return Err(ToolError::new("DOWNLOAD_FAILED", "That download already went to another call, so it was left alone."));
        }
        let bytes = r["bytes"].as_u64();
        // Already where it was asked to go, under its own name: it stays as it is
        if d.filename.is_none() && file.parent().is_some_and(|p| same_path(p, d.folder)) {
            return Ok(merge(confirm_file(file, bytes)?, json!({ "how": "click_download" })));
        }
        place(file, d.folder, &d.filename.clone().unwrap_or_else(|| safe_name(filename)), bytes, "click_download")
    }

    // ---------- uploads ----------

    async fn upload(&self, session: &str, id: i64, a: &Value) -> Answer {
        let paths: Vec<String> = a["paths"].as_array().into_iter().flatten().filter_map(Value::as_str).map(String::from).collect();
        for path in &paths {
            if !Path::new(path).is_absolute() || !Path::new(path).is_file() {
                return Err(ToolError::new("UPLOAD_FAILED", format!("{path} is not a file on this computer.")));
            }
        }
        let Some(element) = a["ref"].as_str().filter(|r| !r.is_empty()) else {
            let window = self.window_of(id).await?;
            // Drawn until the page has the files: Chrome takes them back from one that goes out of sight before
            let answered = async {
                let before = self.files_shown(id, "", &paths).await;
                let answer = self.helper.request("file_dialog.open", json!({ "paths": paths, "existing": true, "window": helper_window(&window) }), 15_000, None).await?;
                Ok(self.files_arrived(id, "", &paths, &answer, &before).await)
            };
            return self.drawn_if_ours(id, answered).await;
        };
        let mut sent = Vec::new();
        for path in &paths {
            let handed = self.send_file(path).await;
            sent.push(handed.map_err(|error| if error.code == "TIMEOUT" { ToolError::new("TIMEOUT", "The files had not all been handed to Chrome when the time ran out, so nothing was attached.") } else { error })?);
        }
        let mut params = json!({ "id": id, "ref": element, "files": sent });
        if a["drop"] == true {
            params["drop"] = json!(true);
        }
        // A control without a file field of its own is pressed once, as a person would, since some take no other click
        let press = a["drop"] != true && Helper::supported();
        params["click"] = json!(!press);
        let r = match self.drawn_if_ours(id, self.ask("upload.set", params, OP_MS)).await {
            Ok(r) => r,
            Err(error) if error.code == "NOT_FILE_INPUT" => {
                let refused = |reason: &str, changes: &Value| ToolError::new("UPLOAD_FAILED", error.detail.clone()).with(json!({ "reason": reason, "changes": changes }));
                if !press {
                    return Err(refused("not_file_input", &error.data["changes"]));
                }
                return match self.upload_through_dialog(session, id, element, &paths).await? {
                    Ok(done) => Ok(done),
                    Err(effect) => Err(refused("no_picker_yet", &effect["changes"])),
                };
            }
            Err(error) if error.code == "TIMEOUT" => {
                return Err(ToolError::new("TIMEOUT", "The files can still be attached, so look whether the page lists them before you try again."));
            }
            Err(error) => return Err(error),
        };
        let mut out = json!({ "attached": r["set"].as_i64().unwrap_or(sent.len() as i64) });
        if truthy(&r["field"]) {
            out["field"] = r["field"].clone();
        }
        // The page listing the files itself says more than its file field holding them
        if r["shown"].as_array().is_some_and(|s| !s.is_empty()) {
            out["shown"] = r["shown"].clone();
        }
        if r["how"] == "dropped" {
            // Files handed over by a drop are only as good as the page's acceptance of them
            if r["accepted"] != true {
                let field = r["field"].as_str().unwrap_or("That control");
                return Err(ToolError::new("UPLOAD_FAILED", format!("{field} is not a file field and did not take the files when they were dropped on it.")).with(json!({ "how": "dropped", "field": r["field"] })));
            }
            return Ok(merge(out, json!({ "how": "dropped", "confirmed": false })));
        }
        // A file field that cleared itself, or holds other files than were sent, is reported as not confirmed
        Ok(merge(out, json!({ "how": "file_input", "confirmed": r["confirmed"] != false })))
    }

    /// Which of these files the page holds or names now
    async fn files_shown(&self, id: i64, element: &str, paths: &[String]) -> Value {
        self.ask("upload.check", json!({ "id": id, "ref": element, "names": file_names(paths) }), 4000).await.unwrap_or_default()
    }

    /// What to say once Chrome's Open dialog took the files. That says nothing about the page yet. The field it opened holding them
    /// does, or the page naming them.
    /// before is what the page named already, from an earlier upload of the same file, which says nothing about this one.
    async fn files_arrived(&self, id: i64, element: &str, paths: &[String], opened: &Value, before: &Value) -> Value {
        let named_before = before["shown"].as_array().cloned().unwrap_or_default();
        let names = file_names(paths);
        let mut out = json!({ "attached": opened["opened"].as_i64().unwrap_or(paths.len() as i64), "how": "open_dialog", "confirmed": false });
        for _ in 0..8 {
            sleep(ms(400)).await;
            let now = self.files_shown(id, element, paths).await;
            let shown = now["shown"].as_array().cloned().unwrap_or_default();
            let all = names.iter().all(|name| shown.iter().any(|s| s == name));
            // Each of them, and none that was there already
            let news = all && !names.iter().any(|name| named_before.iter().any(|s| s == name));
            if (truthy(&now["held"]) && now["held"] != before["held"]) || news {
                out["confirmed"] = json!(true);
            }
            if !shown.is_empty() {
                out["shown"] = json!(shown);
            }
            if all && out["confirmed"] == true {
                break;
            }
        }
        out
    }

    /// For a control that opens Chrome's Open dialog and has no file field of its own, such as an item in a menu: a click the page
    /// takes as a person's, then the dialog that click raised in this window is answered. When it raised none, what the click did
    /// instead.
    async fn upload_through_dialog(&self, session: &str, id: i64, element: &str, paths: &[String]) -> Result<Result<Value, Value>, ToolError> {
        let window = self.window_id_of(id).await?;
        let before = self.files_shown(id, element, paths).await;
        self.with_window(self.turn_of(id, window), async {
            let mut open = self.dialogs.wait_for("open", session, id);
            let press = Press { element, accept: false, wait_download: None, waiter: Some(open.waiter()) };
            let (clicked, opened) = {
                let _running = Counted::new(&self.actions);
                let mut click = std::pin::pin!(self.trusted_click(id, &press));
                // The page's own effect is still being gathered while its dialog waits, so both go on together
                let (clicked, dialog) = tokio::select! {
                    clicked = &mut click => (Some(clicked?), open.dialog(3000).await),
                    dialog = open.dialog_after_press(20_000) => (None, dialog),
                };
                // Once the helper has the files its own answer counts, however long it takes, so nothing is said to have failed that
                // may still happen
                let answer = async {
                    match dialog {
                        Some(dialog) => self.helper.request("file_dialog.open", json!({ "paths": paths, "existing": true, "window": dialog.owner(), "dialog": dialog.id() }), 10_000, None).await.map(Some),
                        None => Ok(None),
                    }
                };
                match clicked {
                    Some(clicked) => (clicked, answer.await?),
                    None => {
                        let (clicked, opened) = tokio::join!(click, answer);
                        let opened = opened?;
                        (if opened.is_some() { clicked.unwrap_or(json!({})) } else { clicked? }, opened)
                    }
                }
            };
            self.adopt(session, &clicked["effect"]["openedTabs"]);
            let Some(opened) = opened else { return Ok(Err(clicked["effect"].clone())) };
            Ok(Ok(self.files_arrived(id, element, paths, &opened, &before).await))
        })
        .await
    }

    // ---------- saved logins and prompts ----------

    async fn saved_login(&self, id: i64, a: &Value) -> Answer {
        let element = a["ref"].as_str().unwrap_or("");
        let account = a["account"].as_str().map(str::trim).filter(|x| !x.is_empty());
        let run = async |window: Value| {
            let place = self.ask("login.prepare", json!({ "id": id, "ref": element }), OP_MS).await?;
            let url = place["frameUrl"].as_str().or(place["url"].as_str()).unwrap_or("");
            let params = json!({
                "window": if window.is_null() { self.placed_window(id, &place).await } else { window },
                "field": merge(place["rect"].clone(), pick(&place, &["devicePixelRatio", "viewport"])),
                "account": account,
                // Chrome names a saved login's site after its username only for another host of the same site, so the helper
                // reads a site there only when it is a parent domain of this page's host
                "host": host_of(url),
            });
            let press = Press { element, accept: false, wait_download: None, waiter: None };
            let r = self.press(id, "saved_login.pick", params, 30_000, self.page_agrees(id, &press, &place["window"]["id"])).await?;
            Ok(if account.is_some() { json!({ "picked": r["picked"] }) } else { json!({ "accounts": r["accounts"] }) })
        };
        let window = self.window_id_of(id).await?;
        self.with_window(self.turn_of(id, window), self.staged(id, run, Unless::Always)).await
    }

    async fn browser_prompts(&self, a: &Value) -> Answer {
        if !a["profile"].is_null() {
            self.ensure_extension().await?;
        }
        let r = self.helper.request("prompts.list", json!({}), 20_000, None).await?;
        let all: Vec<Value> = r["prompts"].as_array().cloned().unwrap_or_default();
        // With several profiles a prompt is this one's when its window is. One that no window can be told for is named to all, and
        // answered for none.
        // A profile whose extension is not connected can have prompts up too.
        let several = self.exts.borrow().len() > 1 || crate::chrome::profiles().len() > 1;
        let (mut here, mut elsewhere) = (Vec::new(), Vec::new());
        if several {
            let windows: Vec<i64> = self.ask("tabs.list", json!({}), OP_MS).await?["windows"].as_array().into_iter().flatten().filter_map(|w| w["id"].as_i64()).collect();
            for prompt in &all {
                match self.window_of_dialog(prompt).await {
                    Some(window) if windows.contains(&window) => here.push(prompt["id"].clone()),
                    Some(_) => elsewhere.push(prompt["id"].clone()),
                    None => {}
                }
            }
        }
        if a["action"] == "press" {
            if !truthy(&a["button"]) {
                return Err(invalid("Give the button to press."));
            }
            let mut params = pick(a, &["id", "title", "button"]);
            if several {
                // The helper knows no profiles, so it is told the one prompt that is meant
                params["id"] = self.meant_prompt(a, &all, &here, &elsewhere)?["id"].clone();
            }
            let r = self.helper.request("prompts.press", params, 20_000, None).await?;
            return Ok(merge(json!({ "pressed": a["button"], "closed": r["closed"] }), pick(a, &["title"])));
        }
        // Only what asks something: a prompt with buttons, or a file dialog, never Chrome's download list
        let asks = |p: &&Value| ["save", "open", "folder", "credential", "box"].contains(&p["kind"].as_str().unwrap_or("")) || is_prompt(p);
        let prompts: Vec<Value> = all.iter().filter(asks).filter(|p| !elsewhere.contains(&p["id"])).map(prompt_shape).collect();
        Ok(json!({ "prompts": prompts }))
    }

    /// The one prompt of this profile a press names, by its id, its title or its button
    fn meant_prompt<'a>(&self, a: &Value, all: &'a [Value], here: &[Value], elsewhere: &[Value]) -> Result<&'a Value, ToolError> {
        let same = |a: &Value, b: &Value| a.as_str().zip(b.as_str()).is_some_and(|(a, b)| a.to_lowercase() == b.to_lowercase());
        let meant = |p: &&Value| {
            if !a["id"].is_null() {
                p["id"] == a["id"]
            } else if truthy(&a["title"]) {
                same(&p["title"], &a["title"])
            } else {
                p["buttons"].as_array().is_some_and(|all| all.iter().any(|b| same(b, &a["button"])))
            }
        };
        let named: Vec<&Value> = all.iter().filter(meant).collect();
        let mine: Vec<&Value> = named.iter().copied().filter(|p| here.contains(&p["id"])).collect();
        let profile = self.in_use().map(|p| p.label()).unwrap_or_default();
        match mine[..] {
            [one] => Ok(one),
            [] if named.is_empty() => Err(ToolError::new("NO_PROMPT", "No open Chrome prompt matches. It may have closed.")),
            [] => {
                let why = if named.iter().all(|p| elsewhere.contains(&p["id"])) { "prompts.elsewhere" } else { "prompts.unsure" };
                Err(ToolError::new("NO_PROMPT", crate::text::phrase(why, &[("profile", &profile)])))
            }
            _ => Err(ToolError::new("AMBIGUOUS", format!("{} prompts match in {profile}. Name one by id.", mine.len())).with(json!({ "prompts": mine.iter().map(|p| prompt_shape(p)).collect::<Vec<_>>() }))),
        }
    }
}

/// A press the page takes as a person's
struct Press<'a> {
    element: &'a str,
    /// Whether the page's own confirm() and prompt() are accepted
    accept: bool,
    /// How long to watch for a download that follows
    wait_download: Option<i64>,
    /// The wait for the dialog this press raises
    waiter: Option<Rc<Waiter>>,
}

/// A download that starts from a click on an element
struct ByClick<'a> {
    session: &'a str,
    id: i64,
    element: &'a str,
    folder: &'a Path,
    filename: Option<String>,
    window: i64,
}

fn file_names(paths: &[String]) -> Vec<String> {
    paths.iter().map(|p| Path::new(p).file_name().unwrap_or_default().to_string_lossy().into_owned()).collect()
}
fn downloads_seen(r: &Value) -> Value {
    if r["chromeDownloads"].as_array().is_some_and(|d| !d.is_empty()) { pick(r, &["chromeDownloads"]) } else { json!({}) }
}

/// Takes what was typed out of a result whose field the extension marked as a password, code or card field
fn hide_secret(result: &mut Value, typed: &Value) {
    fn hide(value: &mut Value, secret: &str) {
        match value {
            Value::String(text) if text.contains(secret) => *text = text.replace(secret, "(hidden)"),
            Value::Array(items) => items.iter_mut().for_each(|v| hide(v, secret)),
            Value::Object(fields) => fields.values_mut().for_each(|v| hide(v, secret)),
            _ => {}
        }
    }
    let marked = result["secret"] == true || result["effect"]["secret"] == true || result["effect"]["did"]["secret"] == true;
    if let Some(secret) = typed.as_str().filter(|s| marked && !s.is_empty()) {
        hide(result, secret);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_read_as_the_address_bar_reads_them() {
        for (given, opened) in [
            ("example.com/x", "https://example.com/x"),
            ("about:blank", "about:blank"),
            ("localhost:3000/app", "http://localhost:3000/app"),
            ("127.0.0.1:80", "http://127.0.0.1:80"),
            ("127.example.com", "https://127.example.com"),
            ("[::1]:8080/", "http://[::1]:8080/"),
            ("example.test:8443/app", "https://example.test:8443/app"),
            ("https:/example.test/app", "https:/example.test/app"),
            ("mailto:a@example.com", "mailto:a@example.com"),
            ("localhost:3000\\app", "http://localhost:3000\\app"),
            ("javascript:alert(1)", "javascript:alert(1)"),
        ] {
            assert_eq!(full_address(given), opened, "{given}");
        }
    }

    #[test]
    fn hosts() {
        assert_eq!(host_of("https://user:x@login.example.com:8443/a?b#c"), "login.example.com");
        assert_eq!(host_of("about:blank"), "");
        assert_eq!(host_of("http://[::1]/"), "[::1]");
    }

    #[test]
    fn tab_ids() {
        assert_eq!(tab_id(&json!("t812")).unwrap(), 812);
        assert_eq!(tab_id(&json!(812)).unwrap(), 812);
        assert!(tab_id(&json!("t-1")).is_err() && tab_id(&json!("tab 8")).is_err() && tab_id(&Value::Null).is_err());
    }

    #[test]
    fn a_marked_field_keeps_its_value_out_of_the_result() {
        let mut marked = json!({ "effect": { "secret": true, "newText": ["Password: hunter2 is weak"], "did": { "value": "hunter2" } } });
        hide_secret(&mut marked, &json!("hunter2"));
        assert!(!marked.to_string().contains("hunter2"), "{marked}");
        let mut plain = json!({ "effect": { "newText": ["Hello Ada"] } });
        hide_secret(&mut plain, &json!("Ada"));
        assert!(plain.to_string().contains("Ada"));
    }
}
