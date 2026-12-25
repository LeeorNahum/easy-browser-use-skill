//! Turns results and errors into the text an agent reads, with the phrases in text/messages.json.
use crate::files;
use crate::text::{self, phrase as p};
use regex_lite::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

/// One line of text: what the value says, with every run of whitespace as one space
pub fn line(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::String(s) => flat(s),
        other => flat(&other.to_string()),
    }
}
pub fn flat(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn quoted(s: &str) -> String {
    Value::String(s.to_string()).to_string()
}
fn list(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}
/// Whether a value counts as present: not null, false, empty text or zero
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::String(s) => !s.is_empty(),
        Value::Number(n) => n.as_f64() != Some(0.0),
        _ => true,
    }
}
fn join(parts: &[String], with: &str) -> String {
    parts.iter().filter(|s| !s.is_empty()).cloned().collect::<Vec<_>>().join(with)
}
fn ended(text: &str) -> String {
    if text.is_empty() || text.ends_with(['.', '!', '?']) { text.to_string() } else { format!("{text}.") }
}
fn size(value: &Value) -> Option<String> {
    let n = value.as_i64().filter(|n| *n >= 0)?;
    Some(format!("{n} {}", if n == 1 { "byte" } else { "bytes" }))
}
fn once(lines: Vec<String>) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    for line in lines {
        if !seen.contains(&line) {
            seen.push(line);
        }
    }
    seen
}

// ---------- errors ----------

pub fn error_text(code: &str, detail: &str, data: &Value) -> String {
    let prompts = prompt_lines(list(&data["prompts"]));
    let mut parts = vec![format_error(code, detail, data, !prompts.is_empty())];
    parts.extend(prompts);
    let said: Vec<String> = list(&data["effect"]["newText"]).iter().map(|t| quoted(&line(t))).collect();
    if code == "DOWNLOAD_FAILED" && !said.is_empty() {
        parts.push(p("error.page_said", &[("text", &said.join(", "))]));
    }
    join(&parts, " ")
}

fn format_error(code: &str, detail: &str, data: &Value, has_prompts: bool) -> String {
    static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)https?://[^\s)]+").unwrap());
    let (message, hint) = text::error(code);
    let reason = flat(detail);
    let why = data["reason"].as_str().unwrap_or("");
    let c = ("code", code);
    if let Some(address) = data["unused"].as_str() {
        return p("error.tab_unused", &[c, ("url", address)]);
    }
    match (code, why) {
        ("DOWNLOAD_AMBIGUOUS", _) => {
            let mut parts = vec![format!("{code}: {message}")];
            for d in list(&data["effect"]["chromeDownloads"]) {
                let name = line(if truthy(&d["filename"]) { &d["filename"] } else { &d["url"] });
                match d["bytes"].as_i64().filter(|n| *n >= 0 && d["state"] == "complete") {
                    Some(bytes) if !name.is_empty() => parts.push(format!("{name} ({bytes} bytes)")),
                    _ => parts.push(name),
                }
            }
            parts.push(hint.to_string());
            return join(&parts, " ");
        }
        ("DOWNLOAD_FAILED", "html_instead_of_file") => {
            let at = URL.find(&reason).map(|m| format!(" at {}", m.as_str().trim_end_matches([',', '.', ';']))).unwrap_or_default();
            return p("error.html", &[c, ("at", &at)]);
        }
        ("DOWNLOAD_FAILED", "empty_capture") => {
            let name = line(&data["filename"]);
            let of = if name.is_empty() { String::new() } else { format!(" for {}", quoted(&name)) };
            return p("error.empty", &[c, ("for", &of)]);
        }
        ("UPLOAD_FAILED", "not_file_input" | "no_picker_yet") => {
            let did: Vec<String> = list(&data["changes"]).iter().map(line).collect();
            let did = if did.is_empty() { String::new() } else { p("error.click_did", &[("changes", &did.join(", "))]) };
            return join(&[p(if why == "no_picker_yet" { "error.no_picker_yet" } else { "error.not_file_input" }, &[c]), did], " ");
        }
        _ => {}
    }
    if code == "UPLOAD_FAILED" && data["how"] == "dropped" {
        let field = line(&data["field"]);
        let page = p("error.the_page", &[]);
        return p("error.drop", &[c, ("field", if field.is_empty() { &page } else { &field })]);
    }
    let title = if code == "USER_ONLY_PROMPT" { line(&data["prompt"]["title"]) } else { String::new() };
    if !title.is_empty() {
        return join(&[p("error.user_only", &[c, ("title", &quoted(&title))]), ended(&reason), hint.to_string()], " ");
    }
    // Each name in quotes, since a username can itself hold a comma
    let offered = if code.starts_with("SAVED_LOGIN_") {
        let names: Vec<String> =
            list(&data["shown"]).iter().filter_map(Value::as_str).map(|n| flat(n.lines().next().unwrap_or(""))).filter(|n| !n.is_empty()).map(|n| quoted(&n)).collect();
        if names.is_empty() {
            String::new()
        } else {
            let said = p("error.offered", &[("accounts", &names.join(", "))]);
            if code == "SAVED_LOGIN_NOT_FOUND" { format!("{said} {}", p("error.offered_pass", &[])) } else { said }
        }
    } else {
        String::new()
    };
    // For a closed tab or a watch that ended, the headline says all there is
    let extra = if reason == message || matches!(code, "TAB_NOT_FOUND" | "WATCH_NOT_FOUND") { String::new() } else { ended(&reason) };
    let head = format!("{}: {message}", if code.is_empty() { "INTERNAL" } else { code });
    // The accounts Chrome does have come first, then the other ways in
    if code == "SAVED_LOGIN_NOT_FOUND" && !offered.is_empty() {
        return join(&[head, extra, offered], " ");
    }
    // A load that failed while Chrome downloaded the same address for another tab says both
    let seen = if code == "NAVIGATION_FAILED" { address_downloads(data).join(" ") } else { String::new() };
    let next = if code == "DOWNLOAD_FAILED" && has_prompts { p("error.download_prompts", &[]) } else { hint.to_string() };
    join(&[head, extra, offered, seen, next], " ")
}

// ---------- dialogs and prompts ----------

fn saved(data: &Value) -> String {
    let path = line(&data["path"]);
    match size(&data["bytes"]) {
        Some(bytes) => p("file.saved", &[("path", &path), ("bytes", &bytes)]),
        None => p("file.saved_size_unknown", &[("path", &path)]),
    }
}

fn file_dialog(d: &Value) -> String {
    if truthy(&d["saved"]) {
        return saved(&json!({ "path": d["saved"], "bytes": d["bytes"] }));
    }
    let open = d["kind"] == "open";
    let label = if open { "Open" } else { "Save As" };
    let owner = window_title(d);
    let title = line(&d["title"]);
    let name = join(
        &[
            p(if open { "dialog.open" } else { "dialog.save" }, &[]),
            if title.is_empty() || title == label { String::new() } else { quoted(&title) },
            if owner.is_empty() { String::new() } else { p("dialog.in", &[("window", &quoted(&owner))]) },
        ],
        " ",
    );
    let next = p(if open { "dialog.use_upload" } else { "dialog.use_download" }, &[]);
    join(&[name, line(&d["error"]), p("dialog.still_open", &[("next", &next)])], " | ")
}

/// The window a dialog or prompt names, as its title alone or as an object that holds it
fn window_title(d: &Value) -> String {
    line(if d["window"].is_object() { &d["window"]["title"] } else { &d["window"] })
}

fn page_dialog(d: &Value) -> String {
    let answer = if d["answer"].is_null() { String::new() } else { p("dialog.answer", &[("answer", &quoted(&line(&d["answer"])))]) };
    join(&[p("dialog.page", &[("type", &line(&d["type"]))]), quoted(&line(&d["message"])), answer], " | ")
}

/// Chrome can repeat a bubble's accessible name in its body and expose the same question twice
fn prompt_body(title: &str, text: &Value) -> String {
    let lines: Vec<String> = match text {
        Value::Array(items) => items.iter().map(line).collect(),
        other => vec![line(other)],
    };
    let mut body = once(lines.into_iter().filter(|t| !t.is_empty() && t != title).collect()).join(" ");
    while !title.is_empty() && (body.starts_with(&format!("{title}: ")) || body.starts_with(&format!("{title} "))) {
        body = body[title.len()..].trim_start_matches(':').trim_start().to_string();
    }
    let half = body.len() / 2;
    if body.len() % 2 == 1 && body.as_bytes()[half] == b' ' && body[..half] == body[half + 1..] {
        body.truncate(half);
    }
    if body == title { String::new() } else { body }
}

struct Shown<'a> {
    key: String,
    prompt: &'a Value,
    kind: String,
    title: String,
    body: String,
    buttons: Vec<String>,
    unclaimed: bool,
}

pub fn prompt_lines(prompts: &[Value]) -> Vec<String> {
    let mut seen: Vec<Shown> = Vec::new();
    for prompt in prompts {
        let kind = match line(&prompt["kind"]).as_str() {
            "" | "bubble" => "prompt".to_string(),
            kind => kind.to_string(),
        };
        let title = line(&prompt["title"]);
        let body = prompt_body(&title, &prompt["text"]);
        let buttons = once(list(&prompt["buttons"]).iter().map(line).filter(|b| !b.is_empty()).collect());
        let key = json!([kind, title, body, window_title(prompt)]).to_string();
        let unclaimed = truthy(&prompt["possiblyAnotherAgents"]);
        match seen.iter_mut().find(|s| s.key == key) {
            Some(known) => {
                if buttons.len() >= known.buttons.len() {
                    known.buttons = buttons;
                }
                known.prompt = prompt;
                known.unclaimed |= unclaimed;
            }
            None => seen.push(Shown { key, prompt, kind, title, body, buttons, unclaimed }),
        }
    }
    seen.into_iter().map(prompt_line).collect()
}

fn prompt_line(s: Shown) -> String {
    match s.kind.as_str() {
        "credential" | "windows_security" => {
            return format!("{} | {}", p("prompt.sign_in", &[]), error_text("USER_ONLY_PROMPT", "", &json!({ "prompt": s.prompt })));
        }
        "save" | "open" => return file_dialog(s.prompt),
        _ => {}
    }
    let label = match s.kind.as_str() {
        "prompt" => p("prompt.prompt", &[]),
        "system" => p("prompt.system", &[]),
        "box" => p("prompt.box", &[]),
        "folder" => p("prompt.folder", &[]),
        _ => p("prompt.other", &[]),
    };
    // A press needs the exact title from browser_prompts, even if it ends mid-sentence
    let question = [&s.title, &s.body].into_iter().filter(|t| !t.is_empty()).map(|t| quoted(t)).collect::<Vec<_>>().join(" | ");
    let choices = if s.buttons.is_empty() { String::new() } else { format!(" ({})", s.buttons.join(" / ")) };
    let next = match s.kind.as_str() {
        "system" => p("prompt.next_system", &[]),
        "folder" => p("prompt.next_folder", &[]),
        _ if s.unclaimed => p("prompt.next_unclaimed", &[]),
        _ if !s.buttons.is_empty() => p("prompt.next_buttons", &[]),
        _ => p("prompt.next_list", &[]),
    };
    format!("{label} | {question}{choices} | {next}")
}

// ---------- results ----------

fn heading(data: &Value) -> String {
    join(&[line(&data["tab"]), line(&data["title"]), line(&data["url"])], " | ")
}

#[derive(PartialEq, Clone, Copy)]
enum Verb {
    Click,
    Fill,
    Key,
    Text,
    Drag,
    Hover,
}

fn action(verb: Verb, data: &Value) -> String {
    let whole = [data.clone()];
    let fields = data["fields"].as_array();
    let items: &[Value] = fields.map(Vec::as_slice).unwrap_or(&whole);
    let real = truthy(&data["real"]);
    let no_change = real && data["effect"]["observed"] == "none";
    let dialogs = list(&data["dialogs"]);
    let mut lines: Vec<String> = Vec::new();
    if real {
        let sent = p("act.real_sent", &[]);
        lines.push(if no_change { p("act.real_no_change", &[("sent", &sent)]) } else { format!("{sent}.") });
    }
    let before = lines.len();
    for item in items {
        effect_lines(verb, item, dialogs.is_empty(), &mut lines);
    }
    let mut prompts: Vec<Value> = list(&data["prompts"]).to_vec();
    for d in dialogs {
        if truthy(&d["type"]) {
            lines.push(page_dialog(d));
        } else if truthy(&d["saved"]) || truthy(&d["error"]) {
            lines.push(file_dialog(d));
        } else if d["kind"] == "save" && !truthy(&d["waiting"]) {
            lines.push(p("act.maybe_saving", &[]));
        } else {
            prompts.push(d.clone());
        }
    }
    let shown = prompt_lines(&prompts);
    if real {
        let told = |key: &str| !list(&data["effect"][key]).is_empty();
        if !no_change && !told("newText") && !told("changes") && !truthy(&data["effect"]["navigated"]) {
            lines.push(p("act.real_verify", &[]));
        }
    } else if shown.is_empty() && lines.len() == before {
        let changed: Vec<&Value> = items.iter().map(|item| &item["effect"]["changed"]).collect();
        let observation = if changed.iter().any(|c| truthy(c)) || items.iter().any(|item| truthy(&item["effect"]["activity"])) {
            p("act.activity", &[])
        } else if changed.iter().all(|c| **c == Value::Bool(false)) {
            p("act.no_response", &[])
        } else {
            p("act.unknown", &[])
        };
        lines.push(p(if verb == Verb::Click { "act.click_next" } else { "act.next" }, &[("observation", &observation)]));
    }
    let target = if let Some(fields) = fields {
        fields.iter().filter(|f| truthy(&f["ref"])).map(|f| format!("[{}]", line(&f["ref"]))).collect::<Vec<_>>().join(", ")
    } else if truthy(&data["control"]) {
        line(&data["control"])
    } else if truthy(&data["effect"]["did"]["clicked"]) {
        line(&data["effect"]["did"]["clicked"])
    } else if truthy(&data["effect"]["did"]["hovered"]) {
        line(&data["effect"]["did"]["hovered"])
    } else if real && truthy(&data["ref"]) {
        format!("[{}]", line(&data["ref"]))
    } else {
        String::new()
    };
    let verb = p(
        match verb {
            Verb::Click => "act.click",
            Verb::Fill => "act.fill",
            Verb::Key => "act.key",
            Verb::Text => "act.text",
            Verb::Drag => "act.drag",
            Verb::Hover => "act.hover",
        },
        &[],
    );
    let mut summary = vec![line(&data["tab"]), join(&[verb, target], " ")];
    summary.extend(once(lines));
    let mut out = vec![join(&summary, " | ")];
    out.extend(shown);
    out.join("\n")
}

/// What one action, or one field of a fill, was seen to do
fn effect_lines(verb: Verb, item: &Value, no_dialogs: bool, lines: &mut Vec<String>) {
    let effect = if item["effect"].is_null() { item } else { &item["effect"] };
    let changes: Vec<String> = list(&effect["changes"]).iter().map(line).filter(|l| !l.is_empty()).map(|l| ended(&l)).collect();
    if truthy(&effect["did"]["mismatch"]) && changes.is_empty() {
        lines.push(p("act.mismatch", &[("ref", &line(&item["ref"]))]));
    }
    lines.extend(changes);
    if truthy(&effect["navigated"]) {
        lines.push(p("act.navigated", &[("heading", &heading(&effect["navigated"]))]));
    } else if truthy(&effect["title"]) {
        lines.push(p("act.title", &[("title", &line(&effect["title"]))]));
    }
    let new_text = list(&effect["newText"]);
    if !new_text.is_empty() {
        lines.push(p("act.new_text", &[("text", &new_text.iter().map(|t| quoted(&line(t))).collect::<Vec<_>>().join(" "))]));
    }
    if truthy(&effect["focus"]) && verb == Verb::Key {
        lines.push(p("act.focus", &[("focus", &line(&effect["focus"]))]));
    }
    if truthy(&effect["partial"]) || truthy(&effect["note"]) {
        let note = line(&effect["note"]);
        lines.push(format!("{} {}", if note.is_empty() { p("act.partial", &[]) } else { note }, p("act.partial_next", &[])));
    }
    for t in list(&effect["openedTabs"]) {
        lines.push(p("act.opened", &[("tab", &format!("t{}", line(&t["id"]))), ("url", &line(&t["url"]))]));
    }
    if !list(&effect["popupBlocked"]).is_empty() {
        lines.push(p("act.popup_blocked", &[]));
    }
    if truthy(&effect["downloadError"]) {
        lines.push(p("act.download_failed", &[("error", &line(&effect["downloadError"]))]));
    }
    if truthy(&effect["filePicker"]) && no_dialogs {
        lines.push(p("act.file_picker", &[]));
    }
    for d in list(&effect["chromeDownloads"]) {
        if d["state"] == "complete" && truthy(&d["filename"]) {
            lines.push(saved(&json!({ "path": d["filename"], "bytes": d["bytes"] })));
        } else if no_dialogs {
            let file = line(if truthy(&d["filename"]) { &d["filename"] } else { &d["url"] });
            lines.push(p("act.chrome_download", &[("state", &line(&d["state"])), ("file", &file)]));
        }
    }
    let download = &effect["download"];
    if truthy(&download["error"]) {
        lines.push(p("act.save_failed", &[("error", &line(&download["error"]))]));
    } else if truthy(&download["saved"]) {
        lines.push(saved(&json!({ "path": download["saved"], "bytes": download["bytes"] })));
    } else if truthy(download) && no_dialogs {
        lines.push(p("act.download_started", &[]));
    }
    if !item["effect"].is_null() {
        lines.extend(list(&effect["dialogs"]).iter().map(page_dialog));
    }
}

/// Said when the page was not done within the call, so that nobody opens it a second time
fn still_loading(data: &Value) -> String {
    if data["status"] == "loading" { p("open.loading", &[]) } else { String::new() }
}

/// A permission prompt that went with its page
fn unanswered(data: &Value) -> String {
    let asked: Vec<String> = list(&data["unanswered"]).iter().map(|p| quoted(&line(if truthy(&p["text"]) { &p["text"] } else { &p["title"] }))).collect();
    if asked.is_empty() { String::new() } else { p("prompts.left_open", &[("prompt", &asked.join(", "))]) }
}

/// How far a scroll went and what it brought
fn scrolled(data: &Value) -> String {
    let effect = &data["effect"];
    let did = &effect["did"];
    let part = line(&did["box"]);
    let within = if part.is_empty() { String::new() } else { p("scroll.box", &[("name", &part)]) };
    let mut lines = vec![format!("{} {}", p("act.scroll", &[]), line(&did["scrolled"]))];
    if did["moved"] == false {
        lines.push(p("scroll.stuck", &[("box", &within)]));
    } else if truthy(&did["position"]) {
        let end = if did["atEnd"] == true && did["grew"] != true { p("scroll.end", &[]) } else if did["atStart"] == true { p("scroll.start", &[]) } else { String::new() };
        lines.push(join(&[p("scroll.moved", &[("position", &line(&did["position"])), ("box", &within)]), end], " "));
    }
    let before = lines.len();
    effect_lines(Verb::Click, data, true, &mut lines);
    if lines.len() == before && did["moved"] == true {
        lines.push(p("scroll.no_new", &[]));
    }
    lines.insert(0, line(&data["tab"]));
    join(&once(lines), " | ")
}

/// A script's value, and what running it did to the tab
fn script(data: &Value) -> String {
    let value = match &data["value"] {
        Value::Null => p("script.none", &[]),
        Value::String(text) => text.clone(),
        other => serde_json::to_string_pretty(other).unwrap_or_default(),
    };
    let mut lines = Vec::new();
    if truthy(&data["effect"]) {
        effect_lines(Verb::Click, data, true, &mut lines);
    }
    lines.extend(list(&data["dialogs"]).iter().filter(|d| truthy(&d["type"])).map(page_dialog));
    let cut = if data["truncated"] == true { p("script.cut", &[("length", &line(&data["length"]))]) } else { String::new() };
    let head = join(&[line(&data["tab"]), join(&lines, " | ")], " | ");
    let mut out = vec![head, value, cut];
    out.extend(prompt_lines(list(&data["prompts"])));
    join(&out, "\n")
}

/// Downloads of the address a tab was sent to that Chrome started after the call began. Chrome does not say which tab
/// started a download, so each is told as what Chrome did, which stays true when it was the user's or another agent's.
/// A file Chrome finished saving is not downloaded again. The download tool is offered for one it did not finish.
fn address_downloads(data: &Value) -> Vec<String> {
    let downloads = list(&data["chromeDownloads"]);
    if downloads.is_empty() {
        return vec![];
    }
    let is_saved = |d: &Value| d["state"] == "complete" && !line(&d["filename"]).is_empty();
    let told = |d: &Value| {
        let name = line(&d["filename"]);
        let what = if is_saved(d) {
            p("address.saved", &[("file", &name)]) + &size(&d["bytes"]).map(|s| format!(" ({s})")).unwrap_or_default()
        } else if d["state"] == "interrupted" {
            p("address.stopped", &[]) + &if truthy(&d["error"]) { format!(" ({})", line(&d["error"])) } else { String::new() }
        } else if files::held_back(d) {
            p("address.held", &[("file", &name)])
        } else if !name.is_empty() && files::over_plain_http(d["url"].as_str().unwrap_or("")) {
            p("address.unsure", &[("file", &name)])
        } else if !name.is_empty() {
            p("address.saving", &[("file", &name)])
        } else {
            p("address.no_name", &[])
        };
        p("address.started", &[("what", &what)])
    };
    let mut seen = once(downloads.iter().map(told).collect());
    if downloads.iter().any(is_saved) {
        seen.push(p("address.move", &[]));
    }
    if !downloads.iter().all(is_saved) {
        seen.push(p("address.choose", &[]));
    }
    seen
}

fn list_tabs(data: &Value) -> String {
    let on = |value: &Value, word: &str| if truthy(value) { word.to_string() } else { String::new() };
    let mut out: Vec<String> = Vec::new();
    for w in list(&data["windows"]) {
        let state = line(&w["state"]);
        out.push(join(
            &[line(&w["window"]), on(&w["stage"], &p("tabs.agents_window", &[])), on(&w["focused"], "focused"), if state == "normal" { String::new() } else { state }],
            " ",
        ));
        for t in list(&w["tabs"]) {
            let owner = match t["owner"].as_str() {
                Some("yours") => p("owner.yours", &[]),
                Some("shown") => p("owner.shown", &[]),
                Some("agent") => p("owner.agent", &[]),
                Some("left") => p("owner.left", &[]),
                _ => p("owner.user", &[]),
            };
            let at = format!("{}. {}", line(&t["position"]), line(&t["tab"]));
            out.push(join(&[at, on(&t["active"], "active"), on(&t["pinned"], "pinned"), owner, line(&t["title"]), line(&t["url"])], " | "));
        }
    }
    if out.is_empty() {
        out.push(p("tabs.none", &[]));
    }
    out.push(in_profile(data));
    join(&out, "\n")
}

/// A Chrome profile by its name, and its account where Chrome has one
fn profile(of: &Value) -> String {
    let account = line(&of["account"]);
    quoted(&line(&of["name"])) + &if account.is_empty() { String::new() } else { format!(" ({account})") }
}
fn in_profile(data: &Value) -> String {
    if data["profile"].is_object() { p("profile.in_use", &[("profile", &profile(&data["profile"]))]) } else { String::new() }
}

fn names(values: &[Value]) -> String {
    values.iter().map(|v| quoted(&line(v))).collect::<Vec<_>>().join(", ")
}

/// Chrome runs the extension from a folder other than the installed copy's, which status and the install both report
pub fn extension_elsewhere(running: Option<&str>, installed: &str, folder: &str) -> String {
    p("extension.elsewhere", &[("running", running.unwrap_or("(none reported)")), ("installed", installed), ("folder", folder)])
}

fn status(data: &Value) -> String {
    let chrome = truthy(&data["chrome"]["running"]);
    let extension = truthy(&data["extension"]["connected"]);
    let helper = truthy(&data["helper"]["running"]);
    let agents = data["agents"].as_i64().unwrap_or(0);
    // Two builds can have one version number, as before a release
    let build = data["server"]["build"].as_str().and_then(|b| b.split_once('-')).map(|(_, day)| format!(" ({day})")).unwrap_or_default();
    let mut parts = vec![format!("Easy Browser Use {}{build}", line(&data["server"]["version"]))];
    if chrome {
        parts.push(p("status.chrome", &[]));
    }
    if extension {
        parts.push(p("status.extension", &[]));
        if helper {
            parts.push(p("status.helper", &[]));
        }
    }
    parts.push(p(if agents == 1 { "status.session" } else { "status.sessions" }, &[("n", &agents.to_string())]));
    let mut advice: Vec<String> = list(&data["missing"]).iter().map(line).collect();
    if chrome && !extension && !truthy(&data["notSetUp"]) {
        advice.push(p("status.not_connected", &[]));
    }
    if extension && !helper {
        if !truthy(&data["helper"]["lastError"]) {
            advice.push(p("status.no_helper", &[]));
        }
        advice.push(p("status.no_helper_next", &[("state", &line(&data["stateFolder"]))]));
    }
    let mut out = vec![parts.join(", ") + ".", advice.join(" ")];
    out.push(in_profile(data));
    let which = |with: bool| {
        let one = |v: &&Value| v["extension"] == with && !(v["name"] == data["profile"]["name"] && v["account"] == data["profile"]["account"]);
        list(&data["profiles"]).iter().filter(one).map(profile).collect::<Vec<_>>().join(", ")
    };
    for (with, phrase) in [(true, "profile.others"), (false, "profile.no_extension")] {
        let others = which(with);
        if !others.is_empty() {
            out.push(p(phrase, &[("others", &others)]));
        }
    }
    if truthy(&data["update"]["pending"]) {
        out.push(p("status.update_pending", &[("version", &line(&data["update"]["pending"]))]));
    }
    if truthy(&data["update"]["error"]) {
        out.push(p("status.update_failed", &[("error", &line(&data["update"]["error"]))]));
    }
    out.extend(prompt_lines(list(&data["dialogs"])));
    join(&out, "\n")
}

/// The text of a tool's result
pub fn result(tool: &str, data: &Value) -> String {
    let tab = line(&data["tab"]);
    let t = ("tab", tab.as_str());
    let with_downloads = |first: String| join(&[first, address_downloads(data).join(" ")], "\n");
    match tool {
        "list_tabs" => list_tabs(data),
        "open_tab" => {
            let opened = p(
                if truthy(&data["front"]) { "open.front" } else if truthy(&data["shown"]) { "open.for_user" } else { "open.opened" },
                &[t, ("position", &line(&data["position"])), ("url", &line(&data["url"]))],
            );
            with_downloads(join(&[opened, still_loading(data), in_profile(data)], " "))
        }
        "close_tab" => join(&[p("close.closed", &[("tab", &line(&data["closed"]))]), unanswered(data)], " "),
        "show_tab" => p(
            match (truthy(&data["front"]), truthy(&data["already"])) {
                (true, _) => "show.front",
                (_, true) => "show.already",
                _ => "show.shown",
            },
            &[t, ("position", &line(&data["position"]))],
        ),
        "navigate" => {
            let zoom = if data["zoom"].is_null() { String::new() } else { p("navigate.zoom", &[("percent", &line(&data["zoom"]))]) };
            with_downloads(join(&[heading(data), zoom, still_loading(data), unanswered(data)], " | "))
        }
        "read_page" => {
            let text = data["text"].as_str().unwrap_or("");
            join(
                &[
                    heading(data),
                    if text.is_empty() { p("read.no_text", &[]) } else { text.to_string() },
                    if data["framesSkipped"] == true { p("read.frames_skipped", &[]) } else { String::new() },
                    if truthy(&data["truncated"]) { p("read.truncated", &[]) } else { String::new() },
                    prompt_lines(list(&data["prompts"])).join("\n"),
                ],
                "\n",
            )
        }
        "find" => find(&tab, data),
        "click" => action(
            if truthy(&data["effect"]["did"]["dragged"]) {
                Verb::Drag
            } else if truthy(&data["effect"]["did"]["hovered"]) {
                Verb::Hover
            } else {
                Verb::Click
            },
            data,
        ),
        "fill" => action(Verb::Fill, data),
        "press_key" => action(if truthy(&data["typed"]) { Verb::Text } else { Verb::Key }, data),
        "scroll" => scrolled(data),
        "run_script" => script(data),
        "screenshot" => join(&[join(&[format!("{tab}: {}", saved(data)), line(&data["note"])], " "), prompt_lines(list(&data["prompts"])).join("\n")], "\n"),
        "wait_for" => {
            if truthy(&data["fired"]) {
                let what = line(&data["what"]);
                let met = p("watch.met", &[]);
                format!("{} {}", p("watch.ended", &[("what", if what.is_empty() { &met } else { &what })]), heading(data)).trim_end().to_string()
            } else {
                p("watch.waiting", &[("seconds", &line(&data["waited_s"])), ("args", &json!({ "watch": data["watch"] }).to_string())])
            }
        }
        "download" => saved(data),
        "upload" => upload(t, data),
        "sign_in_with_saved_login" => saved_login(t, data),
        "browser_prompts" => browser_prompts(data),
        "status" => status(data),
        _ => serde_json::to_string_pretty(data).unwrap_or_default(),
    }
}

fn find(tab: &str, data: &Value) -> String {
    let mut out = vec![tab.to_string()];
    for m in list(&data["matches"]) {
        let state = match &m["state"] {
            Value::Array(parts) => parts.iter().map(line).collect::<Vec<_>>().join(","),
            other => line(other),
        };
        let at = if truthy(&m["ref"]) { format!("[{}]", line(&m["ref"])) } else { String::new() };
        out.push(join(&[at, line(&m["role"]), line(&m["name"]), state], " "));
    }
    if out.len() == 1 {
        out.push(p("find.none", &[]));
    }
    out.extend(prompt_lines(list(&data["prompts"])));
    join(&out, "\n")
}

fn upload(t: (&str, &str), data: &Value) -> String {
    let n = data["attached"].as_i64().unwrap_or(0);
    let files = format!("{n} {}", if n == 1 { "file" } else { "files" });
    let f = ("files", files.as_str());
    // Whether the page itself names the files is what tells an attachment from a file field that was only set
    let shown: Vec<Value> = match &data["shown"] {
        Value::Array(found) => found.clone(),
        Value::String(name) => vec![json!(name)],
        _ => vec![],
    };
    let listed = if shown.is_empty() { p("upload.not_listed", &[]) } else { p("upload.listed", &[("names", &names(&shown))]) };
    let l = ("listed", listed.as_str());
    if data["how"] == "open_dialog" && data["confirmed"] != true {
        // Chrome's dialog took them, which says nothing about the page
        p("upload.unconfirmed", &[t, ("shown", &p("upload.answered", &[f])), l])
    } else if data["how"] == "dropped" || data["confirmed"] == false || n == 0 {
        let what = if data["how"] == "dropped" {
            p("upload.dropped", &[f])
        } else if n > 0 {
            p("upload.field_shows", &[f])
        } else {
            p("upload.field_empty", &[])
        };
        p("upload.unconfirmed", &[t, ("shown", &what), l])
    } else {
        p("upload.selected", &[t, f, l])
    }
}

fn saved_login(t: (&str, &str), data: &Value) -> String {
    if let Some(accounts) = data["accounts"].as_array() {
        return if accounts.is_empty() { p("login.no_accounts", &[t]) } else { p("login.accounts", &[t, ("accounts", &names(accounts))]) };
    }
    let picked = line(&data["picked"]);
    let some = p("login.some", &[]);
    let account = ("account", if picked.is_empty() { some.as_str() } else { &picked });
    format!("{} {}", p("login.selected", &[t, account]), p("login.verify", &[]))
}

fn browser_prompts(data: &Value) -> String {
    let pressed = line(&data["pressed"]);
    if !pressed.is_empty() {
        let title = line(&data["title"]);
        let button = ("button", quoted(&pressed));
        if data["closed"] == false {
            return p("prompts.still_open", &[(button.0, &button.1)]);
        }
        return if title.is_empty() { p("prompts.pressed", &[(button.0, &button.1)]) } else { p("prompts.pressed_in", &[(button.0, &button.1), ("title", &quoted(&title))]) };
    }
    let lines = prompt_lines(list(&data["prompts"]));
    if lines.is_empty() { p("prompts.none", &[]) } else { lines.join("\n") }
}
