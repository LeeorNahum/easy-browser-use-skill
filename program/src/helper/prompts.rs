//! Chrome's own prompts and bubbles: permission requests, the several-downloads request, the restore-pages prompt, the
//! save-password offer, and boxes over file dialogs.
use super::{
    desktop::*,
    files::box_info,
    input::find_browser,
    uia::{Element, Tree},
};
use serde_json::{Value, json};
use windows::Win32::{
    Foundation::*,
    UI::{Accessibility::*, WindowsAndMessaging::*},
};

pub fn list(p: &Value) -> Outcome {
    let browser = find_browser(p, false)?;
    let limit = p["timeoutMs"].as_i64().unwrap_or(4000);
    let prompts: Vec<Value> = snapshot().iter().filter(|s| browser.is_none_or(|b| s.browser == b || ["credential", "system"].contains(&s.kind))).map(|s| read(s, limit, true)).collect();
    Ok(json!({ "prompts": prompts }))
}

/// A prompt of Windows draws its buttons in a separate full-screen window of the same process
fn roots(tree: &Tree, seen: &Seen) -> Outcome<Vec<Element>> {
    let mut windows = vec![seen.win];
    if seen.kind == "system" {
        let pid = seen.win.pid();
        windows.extend(Win::all().into_iter().filter(|w| *w != seen.win && w.visible() && w.pid() == pid));
    }
    windows.into_iter().map(|w| tree.window(w)).collect()
}

/// Reads one prompt's own window and nothing else. A browser window is never read this way, since it holds the user's pages.
/// counted false is for the watcher's own reads, which must never end the helper.
pub fn read(seen: &Seen, limit: i64, counted: bool) -> Value {
    let _ = counted;
    let mut out = seen.json();
    let mut add = |more: Value| more.as_object().into_iter().flatten().for_each(|(k, v)| out[k] = v.clone());
    if seen.kind == "box" {
        let info = box_info(seen.win);
        add(json!({ "text": info["text"], "buttons": info["buttons"] }));
        return out;
    }
    if seen.is_file_dialog() {
        add(json!({ "buttons": [] }));
        return out;
    }
    if seen.win.is_browser() {
        add(json!({ "readProblem": "a browser window is not read" }));
        return out;
    }
    let mine = seen.clone();
    let read = bounded("Reading a Chrome prompt", limit, move || {
        let tree = Tree::new()?;
        let (mut texts, mut buttons, mut items): (Vec<String>, Vec<String>, Vec<String>) = Default::default();
        for root in roots(&tree, &mine)? {
            for e in tree.walk(root, 300) {
                let name = e.name();
                if name.is_empty() || e.offscreen() {
                    continue;
                }
                #[allow(non_upper_case_globals)]
                match e.kind() {
                    UIA_ButtonControlTypeId | UIA_CheckBoxControlTypeId | UIA_RadioButtonControlTypeId => buttons.push(name),
                    UIA_ListItemControlTypeId | UIA_MenuItemControlTypeId | UIA_DataItemControlTypeId => items.push(name),
                    UIA_TextControlTypeId | UIA_PaneControlTypeId | UIA_WindowControlTypeId | UIA_GroupControlTypeId | UIA_DocumentControlTypeId if !texts.contains(&name) => texts.push(name),
                    _ => {}
                }
            }
        }
        let mut found = json!({ "text": texts, "buttons": buttons });
        if !items.is_empty() {
            found["items"] = json!(items);
        }
        Ok(found)
    });
    add(read.unwrap_or_else(|error| json!({ "readProblem": error.message })));
    out
}

fn has_button(seen: &Seen, button: &str, limit: i64) -> bool {
    read(seen, limit, true)["buttons"].as_array().is_some_and(|all| all.iter().filter_map(Value::as_str).any(|b| b.eq_ignore_ascii_case(button)))
}

fn wait_gone_from_sight(win: Win, limit: i64) -> bool {
    let end = crate::common::now_ms() + limit;
    while win.exists() && win.visible() && crate::common::now_ms() < end {
        pause(50);
    }
    !win.exists() || !win.visible()
}

/// A click sent to a prompt's own window, in the middle of a button. The pointer stays where it is.
fn click_in(win: Win, button: &Element) -> Outcome<()> {
    let [left, top, right, bottom] = button.rect().ok_or_else(|| fail("NO_BOX", "The button has no place on the prompt"))?;
    let [at_x, at_y, ..] = win.rect();
    let point = LPARAM((((top + bottom) / 2 - at_y) << 16) as isize | ((left + right) / 2 - at_x) as isize & 0xffff);
    for (message, buttons, wait) in [(WM_MOUSEMOVE, 0, 60), (WM_LBUTTONDOWN, 1, 40), (WM_LBUTTONUP, 0, 0)] {
        unsafe { PostMessageW(Some(win.h()), message, WPARAM(buttons), point) }?;
        pause(wait);
    }
    Ok(())
}

/// Presses a control of a prompt, and says whether it is a plain button, which can be pressed again when nothing came of it. A
/// checkbox would go back.
fn press_in_bubble(seen: &Seen, button: &str, limit: i64, click: bool) -> Outcome<bool> {
    let (mine, wanted) = (seen.clone(), button.to_string());
    let limit = at_most(limit, "Nothing was pressed.")?;
    let due = crate::common::now_ms() + limit;
    let pressed = bounded_act("Pressing a button in a Chrome prompt", limit, move || {
        let tree = Tree::new()?;
        let mut all = Vec::new();
        for root in roots(&tree, &mine)? {
            all.extend(tree.walk(root, 300).into_iter().filter(|e| [UIA_ButtonControlTypeId, UIA_CheckBoxControlTypeId, UIA_RadioButtonControlTypeId, UIA_MenuItemControlTypeId, UIA_ListItemControlTypeId].contains(&e.kind())));
        }
        match all.iter().find(|e| e.name().eq_ignore_ascii_case(&wanted)) {
            Some(hit) => {
                let plain = hit.kind() == UIA_ButtonControlTypeId;
                still_in_time(due, "Nothing was pressed.")?;
                if click { click_in(mine.win, hit) } else { hit.act() }.map(|()| Ok(plain))
            }
            None => Ok(Err(all.iter().map(Element::name).filter(|n| !n.is_empty()).collect::<Vec<_>>())),
        }
    })?;
    pressed.map_err(|others| fail("NO_BUTTON", format!("The prompt has no button named '{button}'")).with("buttons", others))
}

pub fn press(p: &Value) -> Outcome {
    let id = p["id"].as_i64().unwrap_or(0) as isize;
    let title = p["title"].as_str().map(str::to_lowercase);
    let button = p["button"].as_str().unwrap_or("").to_string();
    let limit = p["timeoutMs"].as_i64().unwrap_or(4000);
    if button.is_empty() {
        return Err(fail("INVALID_ARGUMENT", "Give the name of the button to press"));
    }
    let mut hits: Vec<Seen> = snapshot().into_iter().filter(|s| (id == 0 || s.win.0 == id) && title.as_ref().is_none_or(|t| s.title.to_lowercase() == *t)).collect();
    if id == 0 && title.is_none() {
        // No prompt named: take the one prompt that has a button of that name
        hits.retain(|s| ["box", "bubble", "system"].contains(&s.kind));
        if hits.len() > 1 {
            hits.retain(|s| has_button(s, &button, limit));
        }
    }
    let seen = match &hits[..] {
        [] => return Err(fail("NO_PROMPT", "No open Chrome prompt matches. It may have closed.")),
        [one] => one.clone(),
        many => return Err(fail("AMBIGUOUS", format!("{} Chrome prompts match. Name one by id.", many.len())).with("prompts", many.iter().map(|s| read(s, limit, true)).collect::<Vec<_>>())),
    };
    let win = seen.win;
    match seen.kind {
        "credential" => return Err(fail("USER_ONLY_PROMPT", format!("'{}' is a Windows sign-in prompt. Only the user can answer it, so nothing was done.", seen.title)).with("prompt", seen.json())),
        "system" => return Err(fail("NOT_CHROME", format!("'{}' is a Windows prompt, and Windows does not say which program raised it.", seen.title)).with("prompt", seen.json())),
        "save" | "open" | "folder" => return Err(fail("INVALID_ARGUMENT", "A file dialog is answered with a path, not a button").with("prompt", seen.json())),
        _ if win.is_browser() => return Err(fail("NO_PROMPT", "That is a browser window, not a prompt")),
        _ => {}
    }
    before("Nothing was pressed.")?;
    if seen.kind == "box" {
        let target = win.children().into_iter().find(|c| c.class() == "Button" && c.text().replace('&', "").eq_ignore_ascii_case(&button));
        let Some(target) = target else { return Err(fail("NO_BUTTON", format!("The box has no button named '{button}'")).with("box", box_info(win))) };
        unsafe { PostMessageW(Some(win.h()), WM_COMMAND, WPARAM(target.control_id() as usize), LPARAM(target.0)) }?;
    } else {
        let plain = press_in_bubble(&seen, &button, limit, false)?;
        // Some prompts, such as the one for the microphone, take only a mouse press, and Chrome ignores a press on one it only just put
        // up. A prompt that is still there with the same buttons did not take it, so the press goes to its window as a click.
        let before = read(&seen, limit, true)["buttons"].clone();
        if plain && !wait_gone_from_sight(win, 1200) && !before.is_null() && read(&seen, limit, true)["buttons"] == before {
            // The first press went out, so running out of time from here on never means that nothing was done
            let late = |_| fail("TIMEOUT", "The prompt had not closed after the press when the time ran out.").with("outcomeUnknown", true);
            press_in_bubble(&seen, &button, at_most(limit, "").map_err(late)?, true).map_err(|error| if error.code == "EXPIRED" { late(error) } else { error })?;
        }
    }
    Ok(json!({ "prompt": seen.json(), "pressed": button, "closed": wait_gone_from_sight(win, 2000) }))
}
