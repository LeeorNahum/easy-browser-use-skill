//! Chrome's Save As and Open dialogs, answered with window messages only, so nothing moves the focus or types into another
//! program. An existing file is never replaced, and a dialog that cannot be finished stays open and is reported.
use super::{
    desktop::*,
    input::find_browser,
    uia::Tree,
};
use crate::{common::now_ms, sys::wide};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
};
use windows::Win32::{
    Foundation::*,
    UI::{Accessibility::UIA_TextControlTypeId, WindowsAndMessaging::*},
};

const LEFT_OPEN: &str = "The dialog is left open.";

/// A network path can take a long time to answer, so its checks run under a time limit
fn exists(path: &str) -> Outcome<bool> {
    let owned = PathBuf::from(path);
    bounded(&format!("Checking {path}"), 3000, move || Ok(owned.exists())).map_err(|_| fail("BAD_PATH", format!("'{path}' did not answer within 3 s. Nothing more was done.")))
}
/// A file's size, when the disk answers in time
fn size(path: &str) -> Option<u64> {
    let owned = PathBuf::from(path);
    bounded("Reading the file's size", at_most(2000, "").ok()?, move || Ok(fs::metadata(owned).ok().map(|m| m.len()))).ok()?
}
/// The files in a path's folder whose names pass
fn beside(path: &str, wanted: impl Fn(&str) -> bool + Send + 'static) -> Option<HashSet<PathBuf>> {
    let folder = Path::new(path).parent()?.to_path_buf();
    bounded("Listing the folder", 2000, move || {
        let entries = fs::read_dir(folder).map_err(|error| fail("INTERNAL", error.to_string()))?;
        Ok(entries.flatten().filter(|e| wanted(&e.file_name().to_string_lossy().to_lowercase())).map(|e| e.path()).collect())
    })
    .ok()
}
fn partial_downloads(path: &str) -> Option<HashSet<PathBuf>> {
    beside(path, |name| name.ends_with(".crdownload"))
}
/// Files named the path plus something more
fn siblings(path: &str) -> Option<HashSet<PathBuf>> {
    let start = format!("{}.", Path::new(path).file_name()?.to_string_lossy().to_lowercase());
    beside(path, move |name| name.starts_with(&start))
}

fn check_path(path: &str) -> Outcome<()> {
    let bad = |why: &str| Err(fail("BAD_PATH", format!("'{path}' {why} Nothing was touched.")));
    let bytes = path.as_bytes();
    let drive = bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && &bytes[1..3] == b":\\";
    let share = path.strip_prefix(r"\\").is_some_and(|rest| rest.split('\\').filter(|p| !p.is_empty()).count() >= 2);
    if !drive && !share {
        return bad("is not a full path.");
    }
    if path[2..].contains(['<', '>', ':', '"', '|', '?', '*']) || path.chars().any(|c| c < ' ') {
        return bad("holds a character Windows does not allow in a path.");
    }
    Ok(())
}
/// Before anything is watched: the drive or share must exist and the path must fit
fn check_save_path(path: &str) -> Outcome<()> {
    if path.encode_utf16().count() > 259 {
        return Err(fail("BAD_PATH", format!("'{path}' is longer than Windows allows (259 characters). Nothing was touched.")));
    }
    let root = Path::new(path).ancestors().last().unwrap_or(Path::new("")).to_string_lossy().into_owned();
    if !exists(&root)? {
        return Err(fail("BAD_PATH", format!("'{root}' does not exist or did not answer. Nothing was touched.")));
    }
    Ok(())
}

fn post(win: Win, command: MESSAGEBOX_RESULT) -> Outcome<()> {
    Ok(unsafe { PostMessageW(Some(win.h()), WM_COMMAND, WPARAM(command.0 as usize), LPARAM(0)) }?)
}
/// Sends a window message and waits no longer than the request has left, and at most 2 s
fn send(win: Win, message: u32, wparam: usize, lparam: isize) -> Outcome<Option<usize>> {
    let limit = at_most(2000, LEFT_OPEN)?;
    let mut result = 0usize;
    let sent = unsafe { SendMessageTimeoutW(win.h(), message, WPARAM(wparam), LPARAM(lparam), SMTO_ABORTIFHUNG, limit as u32, Some(&mut result)) };
    Ok((sent.0 != 0).then_some(result))
}
fn read_box(edit: Win) -> Outcome<Option<String>> {
    let Some(length) = send(edit, WM_GETTEXTLENGTH, 0, 0)? else { return Ok(None) };
    let mut buffer = vec![0u16; length + 1];
    let read = send(edit, WM_GETTEXT, buffer.len(), buffer.as_mut_ptr() as isize)?;
    Ok(read.map(|n| String::from_utf16_lossy(&buffer[..n.min(length)])))
}
/// In an Open dialog the file name box is the Edit inside the combo box numbered 1148. In a Save As dialog it is the Edit
/// numbered 1001.
fn name_box(dialog: Win, open: bool) -> Option<Win> {
    if open { dialog.control(1148)?.children().into_iter().find(|c| c.class() == "Edit") } else { dialog.children().into_iter().find(|c| c.class() == "Edit" && c.control_id() == 1001) }
}

pub fn wait_gone(win: Win, limit: i64) -> bool {
    let end = now_ms() + limit;
    while win.exists() && now_ms() < end {
        pause(50);
    }
    !win.exists()
}

fn boxes_over(owner: Win) -> Vec<Win> {
    Win::all().into_iter().filter(|w| w.visible() && w.owner() == owner).collect()
}
/// A box's title, its message lines and its buttons
pub fn box_info(win: Win) -> Value {
    let (mut lines, mut buttons) = (Vec::new(), Vec::new());
    for child in win.children().into_iter().filter(|c| c.visible()) {
        let text = child.text().replace('&', "");
        match child.class().as_str() {
            _ if text.is_empty() => {}
            "Button" => buttons.push(text),
            "Static" | "DirectUIHWND" => lines.push(text),
            _ => {}
        }
    }
    // A newer box draws its text where window messages cannot read it, and can take a moment to show it, so it is read through
    // UI Automation, trying a few times
    for attempt in 0..4 {
        if !lines.is_empty() {
            break;
        }
        if attempt > 0 {
            pause(200);
        }
        let read = bounded("Reading a box", 1500, move || {
            let tree = Tree::new()?;
            let mut found: Vec<String> = Vec::new();
            for e in tree.walk(tree.window(win)?, 60) {
                let name = e.name();
                if e.kind() == UIA_TextControlTypeId && !name.is_empty() && !found.contains(&name) {
                    found.push(name);
                }
            }
            Ok(found)
        });
        match read {
            Ok(found) => lines = found,
            Err(_) => break,
        }
    }
    json!({ "id": win.0, "title": win.text(), "text": lines, "buttons": buttons })
}

/// Answers a Save As or an Open dialog, one already open or one that appears while the request has time
pub fn answer(p: &Value, kind: &'static str, cancel: bool) -> Outcome {
    let mut paths: Vec<String> = p["path"].as_str().into_iter().chain(p["paths"].as_array().into_iter().flatten().filter_map(Value::as_str)).map(String::from).collect();
    // A Save As given only a folder keeps the name Chrome suggests
    let folder_only = paths.is_empty() && kind == "save" && p["folder"].is_string();
    if folder_only {
        paths.push(format!("{}\\", p["folder"].as_str().unwrap().trim_end_matches('\\')));
    }
    // The request's one deadline: the wait for the dialog leaves time to fill it, see it close and look for the file
    let limit = time_left();
    let end = now_ms() + limit;
    let after = (limit / 2).clamp(1000, 6500);
    let confirm_ms = 1500.min(after / 3);
    if !cancel {
        if paths.is_empty() {
            return Err(fail("BAD_PATH", "Give a path. Nothing was touched."));
        }
        for path in &paths {
            check_path(path)?;
        }
        if kind == "save" {
            if paths.len() > 1 {
                return Err(fail("BAD_PATH", "A Save As dialog takes one path. Nothing was touched."));
            }
            check_save_path(&paths[0])?;
        } else {
            for path in &paths {
                if !exists(path)? {
                    return Err(fail("BAD_PATH", format!("'{path}' does not exist. Nothing was touched.")));
                }
            }
        }
    }
    let browser = find_browser(p, false)?;
    let wanted = p["dialog"].as_i64().unwrap_or(0) as isize;
    let since = p["since"].as_i64().unwrap_or(0);
    let mine = move |s: &Seen| {
        s.is_file_dialog() && (kind == "any" || s.kind == kind || (kind == "open" && s.kind == "folder")) && s.first_seen >= since && (wanted == 0 || s.win.0 == wanted) && browser.is_none_or(|b| s.browser == b)
    };

    // While waiting, a dialog this request will take is reported as being answered, so the server does not answer it too
    if !cancel {
        answering(Some(Box::new(mine)));
    }
    let found = wait_for_dialog(mine, if cancel { end } else { end - after }, kind);
    answering(None);
    let dialog = found?;
    let win = dialog.win;
    let left_open = |code: &str, why: String| fail(code, why).with("dialog", dialog.json());
    if let Some(over) = boxes_over(win).first() {
        return Err(left_open("BLOCKED", format!("A box titled '{}' is over the dialog. Both are left open. Read what it says, then answer it by its id.", over.text())).with("box", box_info(*over)));
    }
    let mut result = json!({ "dialog": dialog.json() });
    if cancel {
        before("Cancel was not pressed. The dialog is left open.")?;
        post(win, IDCANCEL)?;
        if wait_gone(win, end - now_ms()) {
            result["cancelled"] = json!(true);
            return Ok(result);
        }
        return Err(left_open("OPEN", "The dialog did not close after Cancel".into()));
    }

    let open = dialog.kind != "save";
    let edit = name_box(win, open).ok_or_else(|| left_open("NO_BOX", format!("The dialog has no file name box this helper knows. {LEFT_OPEN}")))?;
    if !open {
        if folder_only {
            // Only a folder was given: take the name Chrome put in the box
            let suggested = read_box(edit)?.unwrap_or_default().trim().to_string();
            if suggested.is_empty() || suggested.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) {
                return Err(left_open("NOT_SET", format!("Chrome suggested no usable file name ('{suggested}'), so give a path. {LEFT_OPEN}")));
            }
            paths[0].push_str(&suggested);
            result["suggestedName"] = json!(suggested);
            check_save_path(&paths[0])?;
        }
        if exists(&paths[0])? {
            return Err(left_open("TAKEN", format!("'{}' already exists. {LEFT_OPEN}", paths[0])));
        }
        let folder = Path::new(&paths[0]).parent().unwrap_or(Path::new("")).to_path_buf();
        let shown = folder.to_string_lossy().into_owned();
        if !exists(&shown)? {
            // Making a folder changes the disk, so a call that overruns is one whose outcome is unknown
            before(&format!("The folder '{shown}' was not made. {LEFT_OPEN}"))?;
            let limit = at_most(3000, &format!("The folder was not made. {LEFT_OPEN}"))?;
            bounded_act(&format!("Making the folder '{shown}'"), limit, move || fs::create_dir_all(folder).map_err(|error| fail("BAD_PATH", error.to_string())))
                .map_err(|error| if error.code == "BAD_PATH" { left_open("BAD_PATH", format!("The folder '{shown}' could not be made ({}). {LEFT_OPEN}", error.message)) } else { error })?;
            result["createdFolder"] = json!(shown);
        }
    }
    let text = if paths.len() > 1 { paths.iter().map(|p| format!("\"{p}\"")).collect::<Vec<_>>().join(" ") } else { paths[0].clone() };
    before(&format!("The path was not typed in. {LEFT_OPEN}"))?;
    let typed = wide(&text);
    if send(edit, WM_SETTEXT, 0, typed.as_ptr() as isize)?.is_none() {
        return Err(left_open("NOT_SET", format!("The dialog did not take the path in time. {LEFT_OPEN}")));
    }
    if read_box(edit)?.as_deref() != Some(&text) {
        return Err(left_open("NOT_SET", format!("The file name box does not hold the path. {LEFT_OPEN}")));
    }

    // Posted, not sent: a rejected name raises a modal box, and a sent message would wait on it
    let siblings_before = if open { None } else { siblings(&paths[0]) };
    let downloads_before = if open { None } else { partial_downloads(&paths[0]) };
    // OK goes out only with time left to see the dialog close, so a reply never says the dialog stayed open while Chrome is still
    // taking the path
    let not_pressed = "OK was not pressed. The dialog is left open with the path in its name box.";
    before(not_pressed)?;
    if time_left() < confirm_ms + 1500 {
        return Err(fail("EXPIRED", not_pressed));
    }
    post(win, IDOK)?;
    let deadline = end - confirm_ms;
    while now_ms() < deadline {
        pause(150);
        if !win.exists() || !win.visible() {
            if !wait_gone(win, (deadline - now_ms()).clamp(0, 1500)) {
                continue;
            }
            // The dialog closing means Chrome took the paths. Whether the file landed, or the page got the files, is for the caller
            // to confirm: "confirmed" says only what was seen on disk.
            if open {
                result["opened"] = json!(paths.len());
                result["confirmed"] = json!(false);
            } else {
                look_for_file(&paths[0], confirm_ms, &mut result, downloads_before, siblings_before);
            }
            result["paths"] = json!(paths);
            return Ok(result);
        }
        // A box over the dialog, such as an error for the name or a question about replacing a file, is never answered blindly: both
        // stay open, with what it says
        if let Some(over) = boxes_over(win).first() {
            return Err(left_open("BLOCKED", format!("A box titled '{}' came up over the dialog. Both are left open.", over.text())).with("box", box_info(*over)));
        }
    }
    // OK went out, so Chrome may still take the path after this reply
    Err(left_open("TIMEOUT", "OK was pressed, but the dialog had not closed when the request's time ran out, so whether Chrome takes the path is unknown. Check the destination and the open prompts.".into()).with("outcomeUnknown", true))
}

fn wait_for_dialog(mine: impl Fn(&Seen) -> bool, until: i64, kind: &str) -> Outcome<Seen> {
    let started = now_ms();
    loop {
        let all = snapshot();
        let mut hits: Vec<Seen> = all.iter().filter(|s| mine(s)).cloned().collect();
        if hits.len() > 1 {
            let listed: Vec<Value> = hits.iter().map(Seen::json).collect();
            return Err(fail("AMBIGUOUS", format!("{} file dialogs match, and each is left open. Name one by its id.", hits.len())).with("dialogs", listed));
        }
        if let Some(hit) = hits.pop() {
            return Ok(hit);
        }
        if now_ms() >= until {
            let others: Vec<Value> = all.iter().filter(|s| s.is_file_dialog()).map(Seen::json).collect();
            let error = fail("NO_DIALOG", format!("No {} dialog appeared in the {} ms this request had left", if kind == "any" { "file" } else { kind }, now_ms() - started));
            return Err(if others.is_empty() { error } else { error.with("otherDialogs", others) });
        }
        pause(100);
    }
}

/// A Save As closing means Chrome took the name. The file itself can take longer, so this waits a little for it and says
/// what is there.
fn look_for_file(path: &str, limit: i64, result: &mut Value, downloads_before: Option<HashSet<PathBuf>>, siblings_before: Option<HashSet<PathBuf>>) {
    result["saved"] = json!(path);
    result["confirmed"] = json!(false);
    let until = now_ms() + limit;
    loop {
        match exists(path) {
            Err(_) => {
                result["fileExists"] = json!("unknown");
                return;
            }
            Ok(true) => {
                // Chrome can create the file empty and write it after, so its size has to hold still before it is reported
                let mut last = None;
                loop {
                    let now = size(path);
                    if now.is_none() || (now == last && now != Some(0)) {
                        break;
                    }
                    last = now;
                    if now_ms() >= until {
                        break;
                    }
                    pause(250);
                }
                result["fileExists"] = json!(true);
                if let Some(bytes) = last {
                    result["bytes"] = json!(bytes);
                    result["confirmed"] = json!(true);
                    result["stillWriting"] = json!(bytes == 0);
                }
                return;
            }
            Ok(false) if now_ms() >= until => break,
            Ok(false) => pause(150),
        }
    }
    result["fileExists"] = json!(false);
    // Chrome writes a download to a .crdownload file in the folder first. Only one that appeared after OK counts, so another
    // download is not mistaken for this one.
    if let (Some(before), Some(now)) = (downloads_before, partial_downloads(path)) {
        result["downloading"] = json!(now.difference(&before).next().is_some());
    }
    // Windows adds the dialog's file type to a name whose extension differs, so mission.ino can land as mission.ino.txt. Without a
    // listing from before OK, nothing can be told apart, so nothing is guessed.
    let (Some(before), Some(now)) = (siblings_before, siblings(path)) else { return };
    let whole = |f: &&PathBuf| {
        let name = f.file_name().unwrap_or_default().to_string_lossy().to_lowercase();
        let more = &name[Path::new(path).file_name().unwrap_or_default().to_string_lossy().to_lowercase().len()..];
        more.rfind('.') == Some(0) && ![".crdownload", ".tmp", ".part", ".partial", ".download"].contains(&more)
    };
    let renamed: Vec<&PathBuf> = now.difference(&before).filter(whole).collect();
    if let [renamed] = renamed[..] {
        let shown = renamed.to_string_lossy().into_owned();
        result["requested"] = json!(path);
        result["saved"] = json!(shown);
        result["renamed"] = json!(true);
        result["fileExists"] = json!(true);
        result["downloading"] = json!(false);
        if let Some(bytes) = size(&shown) {
            result["bytes"] = json!(bytes);
            result["confirmed"] = json!(true);
        }
    }
}
